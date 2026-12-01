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

const repositoryName = Schema.String.check(Schema.isPattern(/^(?!\.{1,2}$)[a-z\d._-]{1,100}$/iu))

export const configuredAlchemyProject = () =>
  pipe(
    appName,
    String.trim,
    String.toLowerCase,
    String.replaceAll(/[^a-z0-9]+/gu, '-'),
    String.replaceAll(/^-|-$/gu, ''),
  )

export const alchemyInvocation = (args: readonly string[]) => {
  const [first, second, extra] = args
  const hasExplicitProject = second !== undefined
  const stage = hasExplicitProject ? second : first

  if (extra !== undefined || !Schema.is(stageName)(stage)) {
    throw new Error('Usage: bun run infra:deploy [rehearsal-slug] <prod|pr-123>')
  }

  return { project: hasExplicitProject ? first : configuredAlchemyProject(), stage }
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

const customRouting = (env: NodeJS.ProcessEnv) => {
  const zoneName = env['AFFECT_CLOUDFLARE_ZONE']
  const zoneId = env['AFFECT_CLOUDFLARE_ZONE_ID']

  if (!Schema.is(zone)(zoneName) || !Schema.is(cloudflareId)(zoneId)) {
    throw new Error('Custom routing requires AFFECT_CLOUDFLARE_ZONE and AFFECT_CLOUDFLARE_ZONE_ID.')
  }

  return { kind: 'custom' as const, zone: zoneName, zoneId }
}

const previewRouting = (env: NodeJS.ProcessEnv) => {
  const host = env['AFFECT_PREVIEW_HOST'] ?? 'workers.dev'

  if (host === 'custom') {
    return customRouting(env)
  }

  if (host !== 'workers.dev') {
    throw new Error('AFFECT_PREVIEW_HOST must be workers.dev or custom.')
  }

  const subdomain = env['AFFECT_WORKERS_SUBDOMAIN']

  if (!Schema.is(dnsLabel)(subdomain)) {
    throw new Error('AFFECT_WORKERS_SUBDOMAIN must be a single DNS label.')
  }

  return { kind: 'workers.dev' as const, subdomain: String.toLowerCase(subdomain) }
}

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
}: {
  project: string | undefined
  stage: string
  env: NodeJS.ProcessEnv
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
  const managedRepository = `${target.owner}/${target.project}`
  const rehearsalRepository = env['AFFECT_REHEARSAL_REPOSITORY']
  const rehearsal = rehearsalRepository !== undefined

  if (rehearsal) {
    const [owner, name, extra] = String.split(rehearsalRepository, '/')

    if (
      String.toLowerCase(owner) !== String.toLowerCase(target.owner) ||
      !Schema.is(repositoryName)(name) ||
      extra !== undefined
    ) {
      throw new Error(
        'AFFECT_REHEARSAL_REPOSITORY must identify a repository under AFFECT_GITHUB_OWNER as owner/repo.',
      )
    }

    if (
      production ||
      String.toLowerCase(name) === target.project ||
      configuredAlchemyProject() === target.project
    ) {
      throw new Error(
        'A rehearsal requires a preview stage and a slug distinct from the configured app and source repository.',
      )
    }
  }

  const common = {
    ...target,
    rehearsal,
    repositoryDescription: 'Provisioned by Affect Alchemy',
    repository: rehearsalRepository ?? managedRepository,
  }

  if (production) {
    const routing = customRouting(env)
    const hostname = `${target.project}.${routing.zone}`

    return {
      ...common,
      production: true as const,
      routing,
      worker: target.project,
      hostname,
      origin: `https://${hostname}`,
      mailDomain: `mail.${target.project}.${routing.zone}`,
      previewAccess: undefined,
      previewRecipients: [],
    }
  }

  const worker = `${target.project}-${target.stage}`
  const routing = previewRouting(env)
  const access = previewAccess(env)

  const hostname =
    routing.kind === 'custom'
      ? `${worker}.${routing.zone}`
      : `${worker}.${routing.subdomain}.workers.dev`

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

type PreviewDomain = { hostname: string; previews_enabled?: boolean | undefined }

export const previewIngressIssue = ({
  target,
  workersDev,
  domains,
}: {
  target: Extract<ReturnType<typeof alchemyTarget>, { production: false }>
  workersDev: { enabled: boolean; previews_enabled: boolean }
  domains: readonly PreviewDomain[]
}) => {
  if (
    (target.routing.kind === 'custom' && workersDev.enabled) ||
    Array.some<PreviewDomain>((domain) => domain.hostname !== target.hostname)(domains)
  ) {
    return 'Retire the existing preview hostname before moving this Worker to a different host.'
  }

  if (
    target.previewAccess.kind !== 'public' &&
    (workersDev.previews_enabled ||
      Array.some<PreviewDomain>((domain) => domain.previews_enabled === true)(domains))
  ) {
    return 'Disable existing alternate preview URLs before publishing an Access-protected preview.'
  }

  return null
}
