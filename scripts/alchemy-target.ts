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

const dnsLabel = Schema.String.check(Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu))
const cloudflareId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u))
const numericId = Schema.String.check(Schema.isPattern(/^[1-9]\d*$/u))
const actionStage = Schema.String.check(Schema.isPattern(/^(?:prod|pr-[1-9][0-9]{0,8})$/u))

const repositoryTarget = Schema.Struct({
  project: slug,
  owner: Schema.String.check(Schema.isPattern(/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/iu)),
  repositoryId: numericId,
  accountId: cloudflareId,
  teamId: numericId,
  stage: actionStage,
})

const mailZone = Schema.Struct({ zone, zoneId: cloudflareId })

const previewAccess = (input: string | undefined) => {
  if (input === undefined || input === '') {
    return { kind: 'cloudflare' as const }
  }

  const emails = Array.map(String.trim)(String.split(input, ','))

  if (!Array.every(isPreviewEmailAddress)(emails)) {
    throw new Error('AFFECT_ACCESS_EMAILS must contain full email addresses.')
  }

  return { kind: 'email' as const, emails }
}

export const actionsTarget = ({ env, domain }: { env: NodeJS.ProcessEnv; domain: string }) => {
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
    accountId: env['CLOUDFLARE_ACCOUNT_ID'],
    teamId: env['AFFECT_CONVEX_TEAM_ID'],
    stage: env['ALCHEMY_STAGE'],
  })

  if (parsed._tag === 'None') {
    throw new Error('Invalid app slug, GitHub repository ID, deploy stage, or provider target.')
  }

  const target = parsed.value
  const repository = `${target.owner}/${project}`

  if (String.toLowerCase(env['GITHUB_REPOSITORY'] ?? '') !== String.toLowerCase(repository)) {
    throw new Error('The app name slug must match this GitHub repository.')
  }

  if (target.stage === 'prod') {
    const configured = Schema.decodeUnknownOption(mailZone)({
      zone: env['AFFECT_CLOUDFLARE_ZONE'],
      zoneId: env['AFFECT_CLOUDFLARE_ZONE_ID'],
    })

    if (configured._tag === 'None') {
      throw new Error('Production requires AFFECT_CLOUDFLARE_ZONE and AFFECT_CLOUDFLARE_ZONE_ID.')
    }

    const routing = { kind: 'custom' as const, ...configured.value }

    if (
      !Schema.is(zone)(domain) ||
      (domain !== routing.zone && !String.endsWith(`.${routing.zone}`)(domain))
    ) {
      throw new Error('Set appDomain to a hostname within the configured production zone.')
    }

    return {
      ...target,
      repository,
      production: true as const,
      routing,
      worker: project,
      hostname: domain,
      origin: `https://${domain}`,
      mailDomain: `mail.${domain}`,
    }
  }

  const previewSubdomain = env['AFFECT_WORKERS_SUBDOMAIN']

  if (!Schema.is(dnsLabel)(previewSubdomain)) {
    throw new Error('AFFECT_WORKERS_SUBDOMAIN must be a single DNS label.')
  }

  const subdomain = String.toLowerCase(previewSubdomain)
  const worker = `${project}-${target.stage}`
  const hostname = `${worker}.${subdomain}.workers.dev`

  return {
    ...target,
    repository,
    production: false as const,
    routing: { kind: 'workers.dev' as const, subdomain },
    worker,
    hostname,
    origin: `https://${hostname}`,
    previewAccess: previewAccess(env['AFFECT_PREVIEW_EMAILS']),
  }
}

type WorkerDomain = { hostname: string; previews_enabled?: boolean | undefined }

export const workerIngressIssue = ({
  target,
  workersDev,
  domains,
}: {
  target: ReturnType<typeof actionsTarget>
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
