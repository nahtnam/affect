import { Array, Effect, Option, Schema, String, pipe } from 'effect'

import { appName } from '../app-config'
import { isPreviewEmailAddress } from '../convex/lib/previewEmailAddress'

const slug = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u),
  Schema.isMaxLength(40),
  Schema.makeFilter((value) => !/-pr-[0-9]+$/u.test(value)),
)

const hostname = Schema.String.check(
  Schema.isPattern(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u),
  Schema.isMaxLength(253),
)

const cloudflareId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u))

const numericId = Schema.String.check(
  Schema.isPattern(/^[1-9]\d*$/u),
  Schema.makeFilter((input) => Number.isSafeInteger(Number(input))),
)

const actionStage = Schema.String.check(Schema.isPattern(/^(?:prod|pr-[1-9][0-9]{0,8})$/u))

const repositoryTarget = Schema.Struct({
  project: slug,
  owner: Schema.String.check(Schema.isPattern(/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/iu)),
  repositoryId: numericId,
  accountId: cloudflareId,
  stage: actionStage,
})

type CloudflareResponse = { status: number; body: unknown }

const activeZones = Schema.Struct({
  success: Schema.Literal(true),
  result: Schema.Array(
    Schema.Struct({
      id: cloudflareId,
      name: hostname,
      status: Schema.Literal('active'),
      account: Schema.Struct({ id: cloudflareId }),
    }),
  ),
  result_info: Schema.Struct({ total_count: Schema.Int }),
})

export const findActiveZoneId = Effect.fnUntraced(function* resolveActiveZone<E, R>({
  domain,
  accountId,
  readCloudflare,
}: {
  domain: string
  accountId: string
  readCloudflare: (path: string) => Effect.Effect<CloudflareResponse, E, R>
}) {
  const labels = String.split(domain, '.')

  for (const index of labels.slice(0, -1).keys()) {
    const name = Array.join(labels.slice(index), '.')

    const { status, body } = yield* readCloudflare(
      `zones?name=${name}&status=active&account.id=${accountId}&match=all`,
    )

    const zones = Schema.decodeUnknownOption(activeZones)(body)

    if (status !== 200 || Option.isNone(zones)) {
      return yield* Effect.die(new Error('Cloudflare could not verify the active DNS zone.'))
    }

    const {
      result,
      result_info: { total_count: count },
    } = zones.value

    if (result.length === 0 && count === 0) {
      continue
    }

    const [zone] = result

    if (
      count !== 1 ||
      result.length !== 1 ||
      zone?.name !== name ||
      zone.account.id !== accountId
    ) {
      return yield* Effect.die(
        new Error('Cloudflare returned an ambiguous or mismatched DNS zone.'),
      )
    }

    return zone.id
  }

  return yield* Effect.die(
    new Error('Set appDomain to a hostname in an active zone visible to the Cloudflare token.'),
  )
})

const workersSubdomain = Schema.Struct({
  success: Schema.Literal(true),
  result: Schema.Struct({
    subdomain: Schema.String.check(Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u)),
  }),
})

export const previewHostname = ({
  worker,
  response: { status, body },
}: {
  worker: string
  response: CloudflareResponse
}) => {
  const observed = Schema.decodeUnknownOption(workersSubdomain)(body)

  if (status !== 200 || Option.isNone(observed)) {
    throw new Error('Cloudflare did not confirm an active workers.dev namespace for the account.')
  }

  return `${worker}.${observed.value.result.subdomain}.workers.dev`
}

const previewAccess = (input: string | undefined) => {
  if (input === undefined || input === '') {
    return { kind: 'cloudflare' as const }
  }

  const emails = Array.map(String.trim)(String.split(input, ','))

  if (!Array.every(isPreviewEmailAddress)(emails)) {
    throw new Error('ALCHEMY_ACCESS_EMAILS must contain full email addresses.')
  }

  return { kind: 'email' as const, emails }
}

export const actionsTarget = ({ env, domain }: { env: NodeJS.ProcessEnv; domain: string }) => {
  if ((env['ALCHEMY_CLOUDFLARE_ACCOUNT_ID'] ?? '') === '') {
    throw new Error('Set the GitHub Actions variable ALCHEMY_CLOUDFLARE_ACCOUNT_ID for this app.')
  }

  const project = pipe(
    appName,
    String.trim,
    String.toLowerCase,
    String.replaceAll(/[^a-z0-9]+/gu, '-'),
    String.replaceAll(/^-|-$/gu, ''),
  )

  const parsed = Schema.decodeUnknownOption(repositoryTarget)({
    project,
    owner: env['GITHUB_REPOSITORY_OWNER'],
    repositoryId: env['GITHUB_REPOSITORY_ID'],
    accountId: env['ALCHEMY_CLOUDFLARE_ACCOUNT_ID'],
    stage: env['ALCHEMY_STAGE'],
  })

  if (parsed._tag === 'None') {
    throw new Error('Invalid app slug, GitHub repository ID, deploy stage, or provider target.')
  }

  const target = parsed.value
  const repository = env['GITHUB_REPOSITORY']

  if (
    repository === undefined ||
    String.toLowerCase(repository) !== `${String.toLowerCase(target.owner)}/${project}`
  ) {
    throw new Error('The app name slug must match this GitHub repository.')
  }

  if (target.stage === 'prod') {
    const mailDomain = `mail.${domain}`

    if (!Schema.is(hostname)(domain) || !Schema.is(hostname)(mailDomain)) {
      throw new Error('Set appDomain to a hostname without a scheme or path.')
    }

    return {
      ...target,
      repository,
      production: true as const,
      worker: project,
      hostname: domain,
      mailDomain,
    }
  }

  return {
    ...target,
    repository,
    production: false as const,
    worker: `${project}-${target.stage}`,
    previewAccess: previewAccess(env['ALCHEMY_ACCESS_EMAILS']),
  }
}

type WorkerDomain = { hostname: string; previews_enabled?: boolean | undefined }

export const workerIngressIssue = ({
  target,
  workersDev,
  domains,
}: {
  target: { production: boolean; hostname: string }
  workersDev: { enabled: boolean; previews_enabled: boolean }
  domains: readonly WorkerDomain[]
}) => {
  if (
    (target.production && workersDev.enabled) ||
    Array.some<WorkerDomain>((domain) => domain.hostname !== target.hostname)(domains)
  ) {
    const deployment = target.production ? 'production' : 'preview'

    return `Retire the existing ${deployment} hostname before moving this Worker to a different host.`
  }

  if (
    !target.production &&
    (workersDev.previews_enabled ||
      Array.some<WorkerDomain>((domain) => domain.previews_enabled === true)(domains))
  ) {
    return 'Disable existing alternate preview URLs before publishing an Access-protected preview.'
  }

  return null
}

const sha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u))
const closedAt = Schema.String.check(Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/u))
const main = 'refs/heads/main'

const validEvent = (production: boolean, event: string | undefined) =>
  production ? event === 'push' : event === 'pull_request' || event === 'pull_request_target'

const cliArgs = (command: string, stage: string) => [
  command,
  '--no-input',
  '--yes',
  '--env-file',
  '/dev/null',
  '--stage',
  stage,
]

const invalid = () =>
  new Error('Expected an authorized GitHub Actions event and matching Alchemy stage.')

export const checkedRequest = ({
  target,
  env,
  args,
  event: payload,
}: {
  target: ReturnType<typeof actionsTarget>
  env: NodeJS.ProcessEnv
  args: string[]
  event: string
}) => {
  const parsedEvent = Schema.decodeOption(Schema.fromJsonString(Schema.Json))(payload)

  if (Option.isNone(parsedEvent)) {
    throw invalid()
  }

  const event = parsedEvent.value
  const close = env['GITHUB_EVENT_NAME'] === 'pull_request_target'
  const command = close ? 'destroy' : 'deploy'
  const expected = cliArgs(command, target.stage)
  const id = Schema.Literal(Number(target.repositoryId))

  const repository = Schema.Struct({
    id,
    full_name: Schema.Literal(target.repository),
    default_branch: Schema.Literal('main'),
    private: Schema.Literal(true),
    fork: Schema.Literal(false),
  })

  if (
    !validEvent(target.production, env['GITHUB_EVENT_NAME']) ||
    env['GITHUB_ACTIONS'] !== 'true' ||
    env['CI'] !== 'true' ||
    !Array.makeEquivalence(String.Equivalence)(args, expected) ||
    !Schema.is(sha)(env['GITHUB_SHA']) ||
    !Schema.is(Schema.Struct({ repository }))(event)
  ) {
    throw invalid()
  }

  if (target.production) {
    if (
      env['GITHUB_REF'] !== main ||
      !Schema.is(
        Schema.Struct({
          ref: Schema.Literal(main),
          deleted: Schema.Literal(false),
          after: Schema.Literal(env['GITHUB_SHA']),
        }),
      )(event)
    ) {
      throw invalid()
    }

    return { close: false as const }
  }

  const number = Number(String.slice(3)(target.stage))

  const pr = Schema.Struct({
    number: Schema.Literal(number),
    state: Schema.Literal(close ? 'closed' : 'open'),
    base: Schema.Struct({ ref: Schema.Literal('main'), repo: repository }),
    head: Schema.Struct({ sha, repo: Schema.Struct({ id }) }),
    closed_at: close ? closedAt : Schema.Null,
  })

  const checked = Schema.decodeUnknownOption(
    Schema.Struct({
      action: close
        ? Schema.Literal('closed')
        : Schema.Literals(['opened', 'reopened', 'synchronize']),
      number: Schema.Literal(number),
      pull_request: pr,
    }),
  )(event)

  if (
    Option.isNone(checked) ||
    env['GITHUB_REF'] !== (close ? main : `refs/pull/${number}/merge`)
  ) {
    throw invalid()
  }

  if (!close) {
    return { close: false as const }
  }

  // A retry must still describe the same closure. main may have advanced since then.
  const expectedPr = checked.value.pull_request

  return {
    close: true as const,
    path: `repos/${target.repository}/pulls/${number}`,
    current: (live: Schema.Json) =>
      Schema.is(pr)(live) &&
      live.head.sha === expectedPr.head.sha &&
      live.closed_at === expectedPr.closed_at,
  }
}
