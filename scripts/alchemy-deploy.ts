import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { argv, env, execPath, stderr, stdout } from 'node:process'
import { Array, Effect, Option, Record, String, pipe } from 'effect'
import { parseEnv } from 'node:util'

import { readTrustedPreview, validateTrustedPreviewSettings } from './alchemy-ci'
import { alchemyEnvKeys, readAlchemyEnv } from './alchemy-env'
import { withAlchemyLocks } from './alchemy-lock'
import { verifyPreviewSource, verifyPushCheck } from './alchemy-source'
import { alchemyInvocation, alchemyTarget, configuredAlchemyProject } from './alchemy-target'

const configKeys = [
  'AFFECT_GITHUB_OWNER',
  'AFFECT_CLOUDFLARE_ZONE',
  'AFFECT_CLOUDFLARE_ZONE_ID',
  'AFFECT_CONVEX_TEAM_ID',
  'AFFECT_REHEARSAL_REPOSITORY',
  'AFFECT_PREVIEW_HOST',
  'AFFECT_WORKERS_SUBDOMAIN',
  'AFFECT_PREVIEW_ACCESS',
  'AFFECT_PREVIEW_EMAILS',
  'ALCHEMY_PROFILE',
  'CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_API_TOKEN',
  'CONVEX_ACCESS_TOKEN',
] as const

const ciKeys = [
  'AFFECT_GITHUB_OWNER',
  'AFFECT_CONVEX_TEAM_ID',
  'AFFECT_WORKERS_SUBDOMAIN',
  'AFFECT_PREVIEW_ACCESS',
  'AFFECT_PREVIEW_EMAILS',
  'AFFECT_PREVIEW_STATE_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_API_TOKEN',
  'CONVEX_ACCESS_TOKEN',
] as const satisfies readonly ((typeof configKeys)[number] | 'AFFECT_PREVIEW_STATE_TOKEN')[]

const readSettings = (filePath: string, label: string, required = false) => {
  try {
    return parseEnv(readFileSync(filePath, 'utf-8'))
  } catch (error) {
    if (!required && error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return {}
    }

    throw new Error(`Could not read the ${label} settings file.`, { cause: error })
  }
}

const selectSettings = (keys: readonly string[], values: NodeJS.ProcessEnv) =>
  Record.fromEntries(Array.map((key: string) => [key, values[key]] as const)(keys))

const gitHubAuth = ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential']

const git = (args: string[], capture = false) => {
  const result = spawnSync('git', args, {
    encoding: 'utf-8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  })

  if (result.status !== 0) {
    throw new Error(`Git ${args[0]} failed. Check the repository, checkout, and GitHub sign-in.`)
  }

  return String.trim(result.stdout ?? '')
}

const gh = (args: string[]) =>
  spawnSync('gh', args, {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })

const githubIdentity = (owner: string) => {
  const token = gh(['auth', 'token', '--hostname', 'github.com'])
  const login = gh(['api', '--hostname', 'github.com', 'user', '--jq', '.login'])

  if (token.status !== 0 || login.status !== 0) {
    throw new Error('Sign in to GitHub.com with gh before deploying.')
  }

  if (String.toLowerCase(String.trim(login.stdout)) !== String.toLowerCase(owner)) {
    const membership = gh([
      'api',
      '--hostname',
      'github.com',
      `user/memberships/orgs/${owner}`,
      '--jq',
      '.state',
    ])

    if (membership.status !== 0 || String.trim(membership.stdout) !== 'active') {
      throw new Error(
        'The GitHub identity must own the target personal account or belong to the target organization.',
      )
    }
  }

  return String.trim(token.stdout)
}

const checkRepository = (target: ReturnType<typeof alchemyTarget>, revision: string) => {
  const repositoryUrl = `https://github.com/${target.repository}.git`

  const originResult = spawnSync('git', ['config', '--get', 'remote.origin.url'], {
    encoding: 'utf-8',
  })

  const origin = String.toLowerCase(String.trim(originResult.stdout ?? ''))

  const sameRepository = Array.some(
    [
      repositoryUrl,
      String.replace(/\.git$/u, '')(repositoryUrl),
      `git@github.com:${target.repository}.git`,
      `git@github.com:${target.repository}`,
    ],
    (url) => String.toLowerCase(url) === origin,
  )

  if (!target.production && !sameRepository) {
    throw new Error('Deploy previews from their own GitHub checkout.')
  }

  if (!target.production) {
    verifyPreviewSource(target, revision, gh)

    if (target.rehearsal) {
      return { repositoryUrl, seedRepository: false, hasOrigin: true }
    }
  }

  const gitHubApi = spawnSync(
    'gh',
    [
      'api',
      '--hostname',
      'github.com',
      `repos/${target.repository}`,
      '--jq',
      '[.private, .description] | @tsv',
    ],
    { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] },
  )

  if (gitHubApi.status !== 0) {
    if (target.production && String.includes('HTTP 404')(gitHubApi.stderr ?? '')) {
      return { repositoryUrl, seedRepository: true, hasOrigin: origin !== '' }
    }

    throw new Error('Unable to verify the target GitHub repository with gh.')
  }

  if (String.trim(gitHubApi.stdout) !== `true\t${target.repositoryDescription}`) {
    throw new Error(
      'The target repository already exists outside this bootstrap. Use a new slug or migrate it separately.',
    )
  }

  if (!target.production) {
    return { repositoryUrl, seedRepository: false, hasOrigin: true }
  }

  const upstream = git([...gitHubAuth, 'ls-remote', repositoryUrl], true)

  const mainRevision = pipe(
    String.split(upstream, '\n'),
    Array.findFirst(String.endsWith('\trefs/heads/main')),
    Option.map((ref) => String.split(ref, '\t')[0]),
    Option.getOrUndefined,
  )

  if (upstream !== '' && mainRevision !== revision) {
    throw new Error(
      'Production deploys require the exact commit on the target repository’s main branch.',
    )
  }

  if (upstream !== '') {
    verifyPushCheck(target.repository, revision, gh)
  }

  return {
    repositoryUrl,
    seedRepository: upstream === '',
    hasOrigin: origin !== '',
  }
}

const guardPreviewLane = ({
  target,
  trusted,
}: {
  target: ReturnType<typeof alchemyTarget>
  trusted: boolean
}) => {
  if (target.production || target.rehearsal) {
    return
  }

  const lane = gh([
    'api',
    '--hostname',
    'github.com',
    `repos/${target.repository}/contents/.github?ref=refs/heads/main`,
    '--jq',
    'any(.[]; .name == "affect-preview-ci" and .type == "file")',
  ])

  const enabled = String.trim(lane.stdout ?? '')

  if (lane.status !== 0 || (enabled !== 'true' && enabled !== 'false')) {
    throw new Error(
      'Could not verify the preview apply lane. Use the trusted CI entry point once enabled.',
    )
  }

  if (trusted && enabled === 'false') {
    throw new Error('The trusted CI preview lane is disabled on main.')
  }

  if (!trusted && enabled === 'true') {
    throw new Error('This repository routes preview applies through trusted GitHub Actions.')
  }
}

const resolvePlanCredential = async ({
  target,
  settings,
  isCI,
}: {
  target: ReturnType<typeof alchemyTarget>
  settings: NodeJS.ProcessEnv
  isCI: boolean
}) => {
  if (isCI) {
    throw new Error('Set CLOUDFLARE_API_TOKEN in the trusted CI environment before planning.')
  }

  const { readPlanCredential } = await import('./alchemy-plan-credential')

  return await Effect.runPromise(
    readPlanCredential({ accountId: target.accountId, profile: settings['ALCHEMY_PROFILE'] }),
  )
}

const runAlchemy = async ({
  target,
  settings,
  appSettings,
  plan,
  isCI,
  trusted,
  githubToken,
}: {
  target: ReturnType<typeof alchemyTarget>
  settings: NodeJS.ProcessEnv
  appSettings: NodeJS.ProcessEnv
  plan: boolean
  isCI: boolean
  trusted: boolean
  githubToken: string | undefined
}) => {
  const { project, stage } = target

  const childEnv: NodeJS.ProcessEnv = {
    ...settings,
    PATH: env['PATH'],
    HOME: env['HOME'],
    USER: env['USER'],
    TMPDIR: env['TMPDIR'],
    ...appSettings,
    AFFECT_PROJECT_NAME: project,
    AFFECT_ALCHEMY_STAGE: stage,
  }

  if (target.production) {
    childEnv['GITHUB_TOKEN'] = githubToken
  }

  if (plan && String.trim(childEnv['CLOUDFLARE_API_TOKEN'] ?? '') === '') {
    childEnv['CLOUDFLARE_API_TOKEN'] = await resolvePlanCredential({ target, settings, isCI })
  }

  // In CI mode, a plan refuses to bootstrap or upgrade state without --yes.
  if (plan || isCI) {
    childEnv['CI'] = 'true'
  }

  const childArgs = trusted
    ? ['scripts/alchemy-ci-apply.ts']
    : [
        'run',
        'alchemy',
        plan ? 'plan' : 'deploy',
        '--stage',
        stage,
        ...(plan ? [] : ['--yes']),
        '--env-file',
        '/dev/null',
      ]

  const result = spawnSync(execPath, ['--no-env-file', ...childArgs], {
    env: childEnv,
    stdio: 'inherit',
  })

  if (result.status !== 0) {
    throw new Error(
      'Alchemy did not finish. Inspect its result before retrying with the same stage.',
    )
  }
}

const deploy = async ({
  target,
  settings,
  appSettings,
  plan,
  isCI,
  expectedRevision,
}: {
  target: ReturnType<typeof alchemyTarget>
  settings: NodeJS.ProcessEnv
  appSettings: NodeJS.ProcessEnv
  plan: boolean
  isCI: boolean
  expectedRevision: string | undefined
}) => {
  const { stage } = target

  if (git(['status', '--porcelain', '--untracked-files=all'], true) !== '') {
    throw new Error('Deploy from a clean checkout so the deployed code matches a commit.')
  }

  const revision = git(['rev-parse', 'HEAD'], true)

  if (expectedRevision !== undefined && revision !== expectedRevision) {
    throw new Error('The checkout does not match the reviewed preview commit.')
  }

  const githubToken = expectedRevision === undefined ? githubIdentity(target.owner) : undefined
  const { repositoryUrl, seedRepository, hasOrigin } = checkRepository(target, revision)

  if (!plan) {
    guardPreviewLane({ target, trusted: expectedRevision !== undefined })
  }

  const route =
    target.routing.kind === 'custom'
      ? `zone ${target.routing.zone} (${target.routing.zoneId})`
      : `workers.dev subdomain ${target.routing.subdomain}`

  const access = target.production ? '' : ` with ${target.previewAccess.kind} preview access`

  stdout.write(
    `GitHub ${target.repository}, Cloudflare account ${target.accountId} ${route}, Convex team ${target.teamId} project ${target.project}, stage ${stage}, revision ${revision}. Site ${target.origin}${access}.\n`,
  )

  await runAlchemy({
    target,
    settings,
    appSettings,
    plan,
    isCI,
    trusted: expectedRevision !== undefined,
    githubToken,
  })

  if (plan) {
    return
  }

  if (seedRepository) {
    // Preserve the source revision and its signature. A concurrent first push must win.
    git([
      ...gitHubAuth,
      'push',
      '--force-with-lease=refs/heads/main:',
      repositoryUrl,
      `${revision}:refs/heads/main`,
    ])
  }

  if (target.production && !hasOrigin) {
    git(['remote', 'add', 'origin', repositoryUrl])
  }

  stdout.write(`Site: ${target.origin} | Source: https://github.com/${target.repository}\n`)
}

const readLocalDeployment = ({ args, isCI }: { args: string[]; isCI: boolean }) => {
  const { project, stage } = alchemyInvocation(args)
  const connection = env['AFFECT_CONNECTION'] ?? 'default'

  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(connection)) {
    throw new Error('AFFECT_CONNECTION must be a lowercase connection name.')
  }

  const configRoot = path.join(env['XDG_CONFIG_HOME'] ?? path.join(homedir(), '.config'), 'affect')

  const connectionSettings = isCI
    ? {}
    : readSettings(
        path.join(configRoot, 'connections', `${connection}.env`),
        'provider connection',
        connection !== 'default',
      )

  const legacy = isCI ? {} : readSettings('.env.alchemy.local', 'local deployment')
  const settings = selectSettings(configKeys, { ...connectionSettings, ...env, ...legacy })
  const target = alchemyTarget({ project, stage, env: settings })

  if (!target.rehearsal && target.project !== configuredAlchemyProject()) {
    throw new Error('The project slug must match app-config.ts outside a rehearsal.')
  }

  const stageSettings = isCI
    ? {}
    : readSettings(
        path.join(
          configRoot,
          'projects',
          target.project,
          target.production ? 'production.env' : 'preview.env',
        ),
        'project stage',
      )

  const appSettings = selectSettings(alchemyEnvKeys(target), {
    ...env,
    ...legacy,
    ...stageSettings,
  })

  return { target, settings, appSettings }
}

const readCIPreview = (request: ReturnType<typeof readTrustedPreview>) => {
  const settings = selectSettings(ciKeys, request.settings)

  const target = alchemyTarget({
    project: configuredAlchemyProject(),
    stage: request.stage,
    env: settings,
  })

  const appKeys = alchemyEnvKeys(target)

  validateTrustedPreviewSettings({
    settings: request.settings,
    allowed: [...ciKeys, ...appKeys],
  })

  if (
    String.toLowerCase(target.repository) !== String.toLowerCase(request.repository) ||
    target.previewAccess?.kind === 'public' ||
    String.trim(settings['CLOUDFLARE_API_TOKEN'] ?? '') === '' ||
    String.trim(settings['AFFECT_PREVIEW_STATE_TOKEN'] ?? '') === ''
  ) {
    throw new Error(
      'Trusted CI requires its own repository, protected preview access, and Cloudflare and state tokens.',
    )
  }

  return { target, settings, appSettings: selectSettings(appKeys, request.settings) }
}

const main = async () => {
  const args = argv.slice(2)
  const plan = args[0] === '--plan'
  const trusted = args[0] === '--ci' ? readTrustedPreview({ args: args.slice(1), env }) : undefined
  const isCI = env['CI'] === 'true' || env['GITHUB_ACTIONS'] === 'true'

  if (env['GITHUB_ACTIONS'] === 'true' && !plan && trusted === undefined) {
    throw new Error('GitHub Actions applies must use the trusted preview entry point.')
  }

  const { target, settings, appSettings } =
    trusted === undefined
      ? readLocalDeployment({ args: plan ? args.slice(1) : args, isCI })
      : readCIPreview(trusted)

  readAlchemyEnv({ env: appSettings, target })

  if (String.trim(settings['CONVEX_ACCESS_TOKEN'] ?? '') === '') {
    throw new Error('Set the Convex team access token in the selected connection.')
  }

  await withAlchemyLocks({
    directory: path.join(homedir(), '.config', 'affect', 'deploy-locks'),
    target,
    run: () =>
      deploy({ target, settings, appSettings, plan, isCI, expectedRevision: trusted?.revision }),
  })
}

try {
  await main()
} catch (error) {
  stderr.write(`${error instanceof Error ? error.message : 'Affect deployment failed.'}\n`)
  process.exitCode = 1
}
