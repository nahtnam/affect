import { Array, Schema, String } from 'effect'

const slug = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u),
  Schema.isMaxLength(40),
  Schema.makeFilter((value) => !/-pr-[0-9]+$/u.test(value)),
)

const zone = Schema.String.check(
  Schema.isPattern(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u),
)

const stageName = Schema.String.check(Schema.isPattern(/^(?:prod|pr-[1-9][0-9]{0,8})$/u))

const repositoryName = Schema.String.check(Schema.isPattern(/^(?!\.{1,2}$)[a-z\d._-]{1,100}$/iu))

export const isAlchemyEmailAddress = Schema.is(
  Schema.String.check(Schema.isPattern(/^[^\s@*,]+@[^\s@*,]+\.[^\s@*,]+$/u)),
)

export const alchemyPreviewEmails = (input: string | undefined) => {
  const emails = Array.map((email: string) => String.trim(email))(String.split(input ?? '', ','))

  if (!Array.every(isAlchemyEmailAddress)(emails)) {
    throw new Error('AFFECT_PREVIEW_EMAILS must contain full email addresses.')
  }

  return emails
}

const Target = Schema.Struct({
  project: slug,
  stage: stageName,
  owner: Schema.String.check(Schema.isPattern(/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/iu)),
  zone,
  zoneId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u)),
  accountId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u)),
  teamId: Schema.String.check(Schema.isPattern(/^[1-9]\d*$/u)),
})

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
    zone: env['AFFECT_CLOUDFLARE_ZONE'],
    zoneId: env['AFFECT_CLOUDFLARE_ZONE_ID'],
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

    if (production || String.toLowerCase(name) === target.project) {
      throw new Error(
        'A rehearsal requires a preview stage and a project slug distinct from the source repository name.',
      )
    }
  }

  const worker = production ? target.project : `${target.project}-${target.stage}`
  const hostname = `${worker}.${target.zone}`

  return {
    ...target,
    production,
    rehearsal,
    worker,
    hostname,
    origin: `https://${hostname}`,
    repositoryDescription: 'Provisioned by Affect Alchemy',
    repository: rehearsalRepository ?? managedRepository,
    mailDomain: `mail.${target.project}.${target.zone}`,
  }
}
