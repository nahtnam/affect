import { Array, Schema, String, pipe } from 'effect'

import { appName } from '../app-config'
import { isPreviewEmailAddress } from '../convex/lib/previewEmailAddress'

const slug = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u),
  Schema.isMaxLength(40),
  Schema.makeFilter((value) => !/-pr-[0-9]+$/u.test(value)),
)

const zone = Schema.String.check(
  Schema.isPattern(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u),
)

const dnsLabel = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u),
)

const cloudflareId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u))

const stageName = Schema.String.check(Schema.isPattern(/^(?:prod|pr-[1-9][0-9]{0,8})$/u))

const normalizeProject = (name: string) =>
  pipe(
    name,
    String.trim,
    String.toLowerCase,
    String.replaceAll(/[^a-z0-9]+/gu, '-'),
    String.replaceAll(/^-|-$/gu, ''),
  )

export const alchemyProjectSlug = (name: string) => {
  const project = normalizeProject(name)

  return Schema.is(slug)(project) ? project : undefined
}

export const configuredAlchemyProject = () => normalizeProject(appName)

export const alchemyInvocation = (args: readonly string[]) => {
  const [stage, extra] = args

  if (extra !== undefined || !Schema.is(stageName)(stage)) {
    throw new Error('Usage: bun run infra:deploy <prod|pr-123>')
  }

  const project = configuredAlchemyProject()

  if (!Schema.is(slug)(project)) {
    throw new Error('Invalid project slug derived from app-config.ts.')
  }

  return { project, stage }
}

export const alchemyPreviewEmails = (input: string | undefined) => {
  const emails = Array.map((email: string) => String.trim(email))(String.split(input ?? '', ','))

  if (!Array.every(isPreviewEmailAddress)(emails)) {
    throw new Error('AFFECT_PREVIEW_EMAILS must contain full email addresses.')
  }

  return emails
}

const Target = Schema.Struct({
  project: slug,
  stage: stageName,
  owner: Schema.String.check(Schema.isPattern(/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/iu)),
  accountId: cloudflareId,
  teamId: Schema.String.check(Schema.isPattern(/^[1-9]\d*$/u)),
})

const configuredZone = (env: NodeJS.ProcessEnv, purpose: string) => {
  const zoneName = env['AFFECT_CLOUDFLARE_ZONE']
  const zoneId = env['AFFECT_CLOUDFLARE_ZONE_ID']

  if (!Schema.is(zone)(zoneName) || !Schema.is(cloudflareId)(zoneId)) {
    throw new Error(`${purpose} requires AFFECT_CLOUDFLARE_ZONE and AFFECT_CLOUDFLARE_ZONE_ID.`)
  }

  return { zone: zoneName, zoneId }
}

const workersDevRouting = (env: NodeJS.ProcessEnv) => {
  const subdomain = env['AFFECT_WORKERS_SUBDOMAIN']

  if (!Schema.is(dnsLabel)(subdomain)) {
    throw new Error('AFFECT_WORKERS_SUBDOMAIN must be a single DNS label.')
  }

  return { kind: 'workers.dev' as const, subdomain: String.toLowerCase(subdomain) }
}

const previewRouting = (env: NodeJS.ProcessEnv) => {
  const host = env['AFFECT_PREVIEW_HOST'] ?? 'workers.dev'

  if (host === 'custom') {
    return { kind: 'custom' as const, ...configuredZone(env, 'Custom routing') }
  }

  if (host !== 'workers.dev') {
    throw new Error('AFFECT_PREVIEW_HOST must be workers.dev or custom.')
  }

  return workersDevRouting(env)
}

const workerHostname = (worker: string, routing: ReturnType<typeof previewRouting>) =>
  routing.kind === 'custom'
    ? `${worker}.${routing.zone}`
    : `${worker}.${routing.subdomain}.workers.dev`

const previewAccess = (env: NodeJS.ProcessEnv) => {
  const emails = env['AFFECT_PREVIEW_EMAILS']
  const access = env['AFFECT_PREVIEW_ACCESS'] ?? (emails === undefined ? 'cloudflare' : 'email')

  switch (access) {
    case 'cloudflare': {
      return {
        kind: 'cloudflare' as const,
        emails: emails === undefined ? [] : alchemyPreviewEmails(emails),
      }
    }

    case 'email': {
      return { kind: 'email' as const, emails: alchemyPreviewEmails(emails) }
    }

    case 'public': {
      return { kind: 'public' as const }
    }

    default: {
      throw new Error('AFFECT_PREVIEW_ACCESS must be cloudflare, email, or public.')
    }
  }
}

export const alchemyTarget = ({
  project,
  stage,
  env,
  domain,
}: {
  project: string | undefined
  stage: string
  env: NodeJS.ProcessEnv
  domain?: string | undefined
}) => {
  const input = Schema.decodeUnknownOption(Target)({
    project,
    stage,
    owner: env['AFFECT_GITHUB_OWNER'],
    accountId: env['CLOUDFLARE_ACCOUNT_ID'],
    teamId: env['AFFECT_CONVEX_TEAM_ID'],
  })

  if (input._tag === 'None') {
    throw new Error('Invalid project slug, stage, or target settings.')
  }

  const target = input.value
  const production = target.stage === 'prod'

  const common = {
    ...target,
    repositoryDescription: 'Provisioned by Affect Alchemy',
    repository: `${target.owner}/${target.project}`,
  }

  if (production) {
    const host = env['AFFECT_PRODUCTION_HOST'] ?? 'custom'

    if (host !== 'custom' && host !== 'workers.dev') {
      throw new Error('AFFECT_PRODUCTION_HOST must be workers.dev or custom.')
    }

    const mailZone = configuredZone(env, 'Production email')

    const routing =
      host === 'custom' ? { kind: 'custom' as const, ...mailZone } : workersDevRouting(env)

    if (
      domain !== undefined &&
      (routing.kind !== 'custom' ||
        !Schema.is(zone)(domain) ||
        (domain !== routing.zone && !String.endsWith(`.${routing.zone}`)(domain)))
    ) {
      throw new Error('The production hostname must be within the configured zone.')
    }

    const hostname = domain ?? workerHostname(target.project, routing)

    return {
      ...common,
      production: true as const,
      routing,
      worker: target.project,
      hostname,
      origin: `https://${hostname}`,
      mailZone,
      mailDomain:
        domain === undefined ? `mail.${target.project}.${mailZone.zone}` : `mail.${domain}`,
      previewAccess: undefined,
      previewRecipients: [],
    }
  }

  const worker = `${target.project}-${target.stage}`
  const routing = previewRouting(env)
  const access = previewAccess(env)
  const hostname = workerHostname(worker, routing)

  return {
    ...common,
    production: false as const,
    routing,
    worker,
    hostname,
    origin: `https://${hostname}`,
    mailDomain: undefined,
    previewAccess: access,
    previewRecipients: access.kind === 'public' ? [] : access.emails,
  }
}

type WorkerDomain = { hostname: string; previews_enabled?: boolean | undefined }

export const workerIngressIssue = ({
  target,
  workersDev,
  domains,
}: {
  target: ReturnType<typeof alchemyTarget>
  workersDev: { enabled: boolean; previews_enabled: boolean }
  domains: readonly WorkerDomain[]
}) => {
  if (
    (target.routing.kind === 'custom' && workersDev.enabled) ||
    Array.some<WorkerDomain>((domain) => domain.hostname !== target.hostname)(domains)
  ) {
    const deployment = target.production ? 'production' : 'preview'

    return `Retire the existing ${deployment} hostname before moving this Worker to a different host.`
  }

  if (
    !target.production &&
    target.previewAccess.kind !== 'public' &&
    (workersDev.previews_enabled ||
      Array.some<WorkerDomain>((domain) => domain.previews_enabled === true)(domains))
  ) {
    return 'Disable existing alternate preview URLs before publishing an Access-protected preview.'
  }

  return null
}
