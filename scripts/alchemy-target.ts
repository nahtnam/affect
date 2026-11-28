import { Schema } from 'effect'

const slug = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u),
  Schema.isMaxLength(40),
  Schema.makeFilter((value) => !/-pr-[0-9]+$/u.test(value)),
)

const zone = Schema.String.check(
  Schema.isPattern(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u),
)

const stageName = Schema.String.check(Schema.isPattern(/^(?:prod|pr-[1-9][0-9]{0,8})$/u))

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
    throw new Error('Invalid project slug, stage, or target settings. See docs/alchemy.md.')
  }

  const target = input.value
  const production = target.stage === 'prod'
  const worker = production ? target.project : `${target.project}-${target.stage}`
  const hostname = `${worker}.${target.zone}`

  return {
    ...target,
    production,
    worker,
    hostname,
    origin: `https://${hostname}`,
    repositoryDescription: 'Provisioned by Affect Alchemy',
    repository: `${target.owner}/${target.project}`,
    mailDomain: `mail.${target.project}.${target.zone}`,
  }
}
