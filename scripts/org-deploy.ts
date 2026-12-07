import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { env, execPath, stderr, stdout } from 'node:process'
import { parseEnv } from 'node:util'
import { Array, Option, Record, Schema, String } from 'effect'
import { alchemyEnvKeys } from './alchemy-env'
import { alchemyPreviewEmails, alchemyTarget } from './alchemy-target'
import {
  OrgEnvError,
  bindingFingerprint,
  maxOrgDeclarationBytes,
  readOrgDeclarations,
  readOrgSecretStore,
  selectOrgBindings,
} from './org-env'
import type { OrgBindings } from './org-env'
import { configureOrgRepository, discoverOrgTargets, verifyOrgTarget } from './org-source'
import type { OrgSource, OrgTarget } from './org-source'

// Only controller-authored diagnostics are safe to include in workflow output.
class DeployDiagnosticError extends Error {
  readonly status: number | undefined

  constructor(message: string, status?: number) {
    super(message)
    this.name = 'DeployDiagnosticError'
    this.status = status
  }
}

const readJson = async (url: URL, options: RequestInit): Promise<unknown> => {
  const response = await fetch(url, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  })

  if (!response.ok) {
    throw new DeployDiagnosticError(
      `Deployment API request failed (HTTP ${response.status}).`,
      response.status,
    )
  }

  return response.status === 204 ? undefined : await response.json()
}

const only = <A>(schema: Schema.Decoder<A>, value: unknown, error: string) => {
  const result = Schema.decodeUnknownOption(schema)(value)

  if (Option.isNone(result)) {
    throw new DeployDiagnosticError(error)
  }

  return result.value
}

const api = (base: string, token: string, extraHeaders?: HeadersInit) => {
  const headers = new Headers(extraHeaders)

  headers.set('Authorization', `Bearer ${token}`)
  headers.set('Content-Type', 'application/json')

  return (endpoint: string, method = 'GET', data?: Schema.JsonObject) =>
    readJson(new URL(endpoint, base), {
      method,
      headers,
      body: data === undefined ? null : JSON.stringify(data),
    })
}

const id = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u))
const name = Schema.String.check(Schema.isPattern(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u))

const Zone = Schema.Struct({
  success: Schema.Literal(true),
  result: Schema.Array(Schema.Struct({ id, name, account: Schema.Struct({ id }) })),
  result_info: Schema.Struct({ total_count: Schema.Int }),
})

const Team = Schema.Struct({
  type: Schema.Literal('teamToken'),
  teamId: Schema.Int.check(Schema.isGreaterThan(0)),
})

const Subdomain = Schema.Struct({
  success: Schema.Literal(true),
  result: Schema.Struct({ subdomain: Schema.String }),
})

const Domain = Schema.Struct({
  success: Schema.Literal(true),
  result: Schema.Array(Schema.Struct({ hostname: name, service: Schema.String, zone_id: id })),
})

const Dns = Schema.Struct({
  success: Schema.Literal(true),
  result: Schema.Array(Schema.Struct({ name, type: Schema.String })),
  result_info: Schema.Struct({ total_pages: Schema.Int }),
})

const Deployment = Schema.Struct({
  id: Schema.Int,
  sha: Schema.String,
  creator: Schema.Struct({ id: Schema.Int }),
  payload: Schema.optionalKey(Schema.Unknown),
})

const DeploymentConfig = Schema.Struct({ configuration: Schema.String })
const isOrgEnvError = Schema.is(OrgEnvError)

const Contents = Schema.Struct({
  type: Schema.Literal('file'),
  encoding: Schema.Literal('base64'),
  size: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxOrgDeclarationBytes })),
  content: Schema.String,
})

const NotFound = Schema.Struct({ status: Schema.Literal(404) })

const DeploymentStatus = Schema.Struct({
  state: Schema.String,
  creator: Schema.Struct({ id: Schema.Int }),
})

type ProviderSettings = {
  accountId: string
  cloudflareToken: string
  convexToken: string
  appSecrets?: ReturnType<typeof readOrgSecretStore>
  fingerprintKey?: string
  accessEmails?: string
}

type Dependencies = {
  cloudflare: (endpoint: string) => Promise<unknown>
  convex: (endpoint: string) => Promise<unknown>
  deploy: (target: OrgTarget, settings: NodeJS.ProcessEnv, bindings: OrgBindings) => Promise<void>
  notice: (message: string) => void
}

const providerSettings = async (
  { accountId }: ProviderSettings,
  { cloudflare, convex }: Dependencies,
) => {
  if (!Schema.is(id)(accountId)) {
    throw new DeployDiagnosticError('Set CLOUDFLARE_ACCOUNT_ID to the deployment account.')
  }

  const [token, ingress] = await Promise.all([
    convex('token_details'),
    cloudflare(`accounts/${accountId}/workers/subdomain`),
  ])

  const team = only(Team, token, 'The controller needs a Convex team credential.')

  const { result } = only(
    Subdomain,
    ingress,
    'Set up workers.dev for the selected Cloudflare account.',
  )

  return {
    AFFECT_CONVEX_TEAM_ID: `${team.teamId}`,
    CLOUDFLARE_ACCOUNT_ID: accountId,
    AFFECT_WORKERS_SUBDOMAIN: result.subdomain,
  }
}

const findZone = async (
  hostname: string,
  accountId: string,
  cloudflare: Dependencies['cloudflare'],
) => {
  const labels = String.split(hostname, '.')

  for (let index = 0; index < labels.length - 1; index += 1) {
    const suffix = Array.join(labels.slice(index), '.')

    const zones = only(
      Zone,
      await cloudflare(`zones?name=${suffix}&status=active&account.id=${accountId}&match=all`),
      'Cloudflare could not verify the deployment zone.',
    )

    if (zones.result_info.total_count === 0 && zones.result.length === 0) {
      continue
    }

    const [zone] = zones.result

    if (
      zones.result_info.total_count !== 1 ||
      zones.result.length !== 1 ||
      zone?.name !== suffix ||
      zone.account.id !== accountId
    ) {
      throw new DeployDiagnosticError(
        'Cloudflare returned an ambiguous zone for appDomain. Verify the active zone and CLOUDFLARE_ACCOUNT_ID in the controller.',
      )
    }

    return zone
  }

  throw new DeployDiagnosticError(
    'Set appDomain to a hostname in an active zone visible to the controller’s Cloudflare token, or correct CLOUDFLARE_ACCOUNT_ID.',
  )
}

const verifyDomain = async (
  target: ReturnType<typeof alchemyTarget>,
  cloudflare: Dependencies['cloudflare'],
) => {
  if (!target.production || target.routing.kind !== 'custom') {
    return
  }

  const { hostname, accountId, worker } = target
  const { zoneId } = target.routing

  const domains = only(
    Domain,
    await cloudflare(`accounts/${accountId}/workers/domains?hostname=${hostname}`),
    'Could not verify hostname ownership.',
  )

  if (domains.result.length !== 0) {
    const [binding] = domains.result

    if (
      domains.result.length !== 1 ||
      binding?.hostname !== hostname ||
      binding.service !== worker ||
      binding.zone_id !== zoneId
    ) {
      throw new DeployDiagnosticError(
        'This hostname routes to another Worker. Choose an unused appDomain or arrange a hostname migration.',
      )
    }

    return
  }

  const dns = only(
    Dns,
    await cloudflare(`zones/${zoneId}/dns_records?name=${hostname}`),
    'Could not verify existing DNS records.',
  )

  if (
    dns.result_info.total_pages > 1 ||
    Array.some<(typeof Dns.Type.result)[number]>((record) =>
      ['A', 'AAAA', 'CNAME'].includes(record.type),
    )(dns.result)
  ) {
    throw new DeployDiagnosticError(
      'Check this hostname for existing A, AAAA, or CNAME records. Choose an unused appDomain or arrange a hostname migration.',
    )
  }
}

const environmentName = (target: OrgTarget) => `affect-${target.stage}`

const currentDeployment = async (
  source: OrgSource,
  target: OrgTarget,
  actorId: number,
  configuration: string | undefined,
) => {
  const base = `repos/${target.repository}/deployments`

  const existing = only(
    Schema.Array(Deployment),
    await source.github(
      `${base}?sha=${target.sha}&environment=${environmentName(target)}&per_page=10`,
    ),
    'Could not read deployment history.',
  )

  const newest = Array.findFirst(
    existing,
    (row) => row.sha === target.sha && row.creator.id === actorId,
  )

  if (Option.isNone(newest)) {
    return false
  }

  const previous = Schema.decodeUnknownOption(
    Schema.Union([DeploymentConfig, Schema.fromJsonString(DeploymentConfig)]),
  )(newest.value.payload)

  if ((Option.isSome(previous) ? previous.value.configuration : undefined) !== configuration) {
    return false
  }

  const statuses = only(
    Schema.Array(DeploymentStatus),
    await source.github(`${base}/${newest.value.id}/statuses?per_page=1`),
    'Could not read the most recent deployment status.',
  )

  return statuses[0]?.creator.id === actorId && statuses[0].state === 'success'
}

const readDeclarations = async (source: OrgSource, target: OrgTarget) => {
  const endpoint = `repos/${target.repository}/contents/.affect/env.json?ref=${target.mainSha}`

  try {
    const file = only(
      Contents,
      await source.github(endpoint),
      '.affect/env.json must be a small JSON file on main.',
    )

    const encoded = String.replaceAll(/[\r\n]/gu, '')(file.content)
    const decoded = Buffer.from(encoded, 'base64')
    const raw = decoded.toString('utf-8')

    if (
      decoded.length !== file.size ||
      decoded.toString('base64') !== encoded ||
      !decoded.equals(Buffer.from(raw))
    ) {
      throw new Error('GitHub could not confirm .affect/env.json content.')
    }

    return readOrgDeclarations(raw)
  } catch (error) {
    if (Schema.is(NotFound)(error)) {
      return readOrgDeclarations(undefined)
    }

    throw error
  }
}

const configuredStage = (
  target: OrgTarget,
  settings: ProviderSettings,
  declarations: ReturnType<typeof readOrgDeclarations>,
  secretStore: ReturnType<typeof readOrgSecretStore>,
) => {
  const production = target.stage === 'prod'
  const inputEmails = production ? '' : String.trim(settings.accessEmails ?? '')

  const accessEmails =
    inputEmails === '' ? undefined : Array.join(alchemyPreviewEmails(inputEmails), ',')

  const bindings = selectOrgBindings({
    repositoryId: target.repositoryId,
    stage: target.stage,
    declarations,
    secretStore,
  })

  // Scope the opaque receipt to one app and stage, even for identical values.
  const fingerprintKey =
    settings.fingerprintKey === undefined
      ? undefined
      : `${settings.fingerprintKey}:${target.repositoryId}:${target.stage}`

  const configuration = bindingFingerprint(bindings, fingerprintKey, accessEmails)

  return { production, accessEmails, bindings, configuration }
}

export const reconcileOrgDeployments = async (
  source: OrgSource,
  settings: ProviderSettings,
  dependencies: Dependencies,
  canStart = () => true,
) => {
  const targets = await discoverOrgTargets(source, dependencies.notice)

  if (targets.length === 0) {
    return
  }

  const actor = only(
    Schema.Struct({ id: Schema.Int }),
    await source.github('user'),
    'Could not identify the controller GitHub credential.',
  )

  let shared: Awaited<ReturnType<typeof providerSettings>> | undefined
  let failures = 0
  const declarationsByRepo = new Map<number, ReturnType<typeof readOrgDeclarations>>()
  const secretStore = settings.appSecrets ?? readOrgSecretStore(undefined)

  for (const target of targets) {
    if (!canStart()) {
      dependencies.notice('Leaving remaining targets for the next deployment run.')
      break
    }

    const label = `${target.repository} ${target.stage} ${target.sha}`

    try {
      const declarations =
        declarationsByRepo.get(target.repositoryId) ?? (await readDeclarations(source, target))

      declarationsByRepo.set(target.repositoryId, declarations)

      const { production, accessEmails, bindings, configuration } = configuredStage(
        target,
        settings,
        declarations,
        secretStore,
      )

      if (await currentDeployment(source, target, actor.id, configuration)) {
        continue
      }

      shared ??= await providerSettings(settings, dependencies)

      const zone = await findZone(target.domain, settings.accountId, dependencies.cloudflare)

      const stageEnv: NodeJS.ProcessEnv = {
        AFFECT_CLOUDFLARE_ZONE: zone.name,
        AFFECT_CLOUDFLARE_ZONE_ID: zone.id,
        ...shared,
        AFFECT_GITHUB_OWNER: source.owner,
        AFFECT_PRODUCTION_HOST: 'custom',
        AFFECT_PREVIEW_HOST: 'workers.dev',
        AFFECT_PREVIEW_ACCESS: accessEmails === undefined ? 'cloudflare' : 'email',
      }

      if (accessEmails !== undefined) {
        stageEnv['AFFECT_PREVIEW_EMAILS'] = accessEmails
      }

      const selected = alchemyTarget({
        project: target.project,
        stage: target.stage,
        domain: target.domain,
        env: stageEnv,
      })

      await verifyOrgTarget(source, target)
      await verifyDomain(selected, dependencies.cloudflare)

      if (production) {
        await configureOrgRepository(source, target)
      }

      dependencies.notice(`Deploying ${label}.`)
      await dependencies.deploy(target, stageEnv, bindings)

      const base = `repos/${target.repository}/deployments`

      const applied = only(
        Deployment,
        await source.github(base, 'POST', {
          ref: target.sha,
          auto_merge: false,
          required_contexts: [],
          environment: environmentName(target),
          production_environment: production,
          transient_environment: !production,
          payload: configuration === undefined ? {} : { configuration },
        }),
        'GitHub did not record the deployment.',
      )

      if (applied.sha !== target.sha || applied.creator.id !== actor.id) {
        throw new Error('GitHub recorded a different deployment source.')
      }

      await source.github(`${base}/${applied.id}/statuses`, 'POST', {
        state: 'success',
        environment_url: selected.origin,
        auto_inactive: false,
      })
    } catch (error) {
      failures += 1
      dependencies.notice(
        `Failed ${label}. ${error instanceof DeployDiagnosticError || isOrgEnvError(error) ? error.message : 'Check source, hostname and provider configuration.'}`,
      )
    }
  }

  if (failures !== 0) {
    throw new DeployDiagnosticError(`${failures} deployment(s) need attention.`)
  }
}

const secret = (key: string) => {
  const value = env[key]

  if (value === undefined || String.trim(value) === '') {
    throw new DeployDiagnosticError(`Set ${key} in the trusted deployment repository.`)
  }

  return value
}

const takeAppSecretStore = () => {
  const context = env['AFFECT_CONTROLLER_SECRET_CONTEXT']

  delete env['AFFECT_CONTROLLER_SECRET_CONTEXT']

  return readOrgSecretStore(context)
}

const run = (command: string, args: string[], options: Parameters<typeof spawnSync>[2]) => {
  const result = spawnSync(command, args, options)

  if (result.status !== 0) {
    throw new Error('A controller command failed.')
  }
}

const prepareSandbox = () => {
  let ready = false

  return () => {
    if (ready) {
      return
    }

    const options = { env: { PATH: env['PATH'], HOME: env['HOME'] }, stdio: 'inherit' } as const

    run(
      'docker',
      [
        'build',
        '-f',
        'scripts/org-sandbox.Dockerfile',
        '-t',
        'affect-org-sandbox:local',
        'scripts',
      ],
      options,
    )
    run('bash', ['scripts/org-sandbox-network.sh'], options)
    ready = true
  }
}

const projectSettings = (source: string, stage: string) => {
  const file = path.join(source, '.affect', stage === 'prod' ? 'production.env' : 'preview.env')

  if (!existsSync(file)) {
    return {}
  }

  const stat = statSync(file)

  if (!stat.isFile() || stat.size > 32_768) {
    throw new Error('Application stage settings must be a small dotenv file.')
  }

  const values = parseEnv(readFileSync(file, 'utf-8'))
  const keys = alchemyEnvKeys({ production: stage === 'prod', previewRecipients: [] })

  return Record.fromEntries(
    Array.map((key: (typeof keys)[number]) => [key, values[key]] as const)(keys),
  )
}

const deployStage =
  (
    sourceApi: OrgSource,
    githubToken: string,
    settings: ProviderSettings,
    prepare: () => void,
  ): Dependencies['deploy'] =>
  async (target, stageEnv, bindings) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'affect-org-'))
    const source = path.join(directory, 'app')
    const currentPath = env['PATH']

    try {
      // Keep credential material out of remote config, subprocess arguments, and the checkout.
      const gitEnv = {
        PATH: currentPath,
        HOME: directory,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
        GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${githubToken}`).toString('base64')}`,
      }

      run('git', ['init', '--quiet', source], { env: gitEnv, stdio: 'ignore' })
      run(
        'git',
        [
          '-C',
          source,
          'fetch',
          '--depth=1',
          '--no-tags',
          `https://github.com/${target.repository}.git`,
          target.sha,
        ],
        { env: gitEnv, stdio: 'ignore' },
      )
      run('git', ['-C', source, 'checkout', '--detach', target.sha], {
        env: {
          PATH: currentPath,
          HOME: directory,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
        },
        stdio: 'ignore',
      })

      if (
        Array.some(readdirSync(source, { withFileTypes: true, recursive: true }), (entry) =>
          entry.isSymbolicLink(),
        )
      ) {
        throw new Error('Application snapshots cannot contain symlinks.')
      }

      prepare()
      await verifyOrgTarget(sourceApi, target)

      run(execPath, ['--config=/dev/null', '--no-env-file', 'scripts/alchemy-ci-apply.ts'], {
        env: {
          PATH: currentPath,
          HOME: directory,
          CI: 'true',
          ...stageEnv,
          ...projectSettings(source, target.stage),
          CLOUDFLARE_API_TOKEN: settings.cloudflareToken,
          CONVEX_ACCESS_TOKEN: settings.convexToken,
          AFFECT_ORG_REPOSITORY_ID: `${target.repositoryId}`,
          AFFECT_PROJECT_NAME: target.project,
          AFFECT_APP_DOMAIN: target.domain,
          AFFECT_APP_SOURCE: source,
          AFFECT_APP_REVISION: target.sha,
          AFFECT_RUNTIME_BINDINGS: JSON.stringify(bindings),
          AFFECT_ARTIFACT_DIR: path.join(directory, 'worker'),
          ALCHEMY_STAGE: target.stage,
        },
        stdio: ['ignore', 'inherit', 'inherit'],
      })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }

if (import.meta.main) {
  try {
    const owner = secret('GITHUB_REPOSITORY_OWNER')
    const controller = secret('GITHUB_REPOSITORY')

    if (secret('AFFECT_DEPLOY_CONTROLLER') !== controller) {
      throw new Error('The workflow must run in its designated controller repository.')
    }

    const githubToken = secret('DEPLOY_GITHUB_TOKEN')

    const settings = {
      accountId: secret('CLOUDFLARE_ACCOUNT_ID'),
      cloudflareToken: secret('CLOUDFLARE_API_TOKEN'),
      convexToken: secret('CONVEX_ACCESS_TOKEN'),
      appSecrets: takeAppSecretStore(),
      accessEmails: env['AFFECT_ACCESS_EMAILS'] ?? '',
      fingerprintKey: githubToken,
    }

    const source: OrgSource = {
      owner,
      controller,
      github: api('https://api.github.com/', githubToken, {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      }),
    }

    const repository = only(
      Schema.Struct({
        full_name: Schema.Literal(controller),
        private: Schema.Literal(true),
        default_branch: Schema.Literal('main'),
      }),
      await source.github(`repos/${controller}`),
      'The controller must be a private repository with a main branch.',
    )

    if (env['GITHUB_REF'] !== `refs/heads/${repository.default_branch}`) {
      throw new Error('Run the controller workflow from main.')
    }

    // Keep room for a backend push and a Worker build before the runner timeout.
    const startDeadline = performance.now() + 20 * 60_000

    await reconcileOrgDeployments(
      source,
      settings,
      {
        cloudflare: api('https://api.cloudflare.com/client/v4/', settings.cloudflareToken),
        convex: api('https://api.convex.dev/v1/', settings.convexToken),
        deploy: deployStage(source, githubToken, settings, prepareSandbox()),
        notice: (message) => {
          stdout.write(`${message}\n`)
        },
      },
      () => performance.now() < startDeadline,
    )
  } catch (error) {
    stderr.write(
      `${error instanceof DeployDiagnosticError || isOrgEnvError(error) ? error.message : 'The organization deployment controller failed. Check its provider settings and deployment logs.'}\n`,
    )
    process.exitCode = 1
  }
}
