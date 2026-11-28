import { env } from 'node:process'

import * as Cloudflare from '@alchemy.run/cloudflare'
import * as GitHub from '@alchemy.run/github'
import * as Convex from '@samebase/alchemy-convex'
import * as Alchemy from 'alchemy'
import { map as mapOutput } from 'alchemy/Output'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { Array as Arr, Config, Effect, Layer, Option, Redacted, Schema, String } from 'effect'

import { alchemyTarget } from './scripts/alchemy-target'

const project = env['AFFECT_PROJECT_NAME']
const target = alchemyTarget({ project, stage: env['AFFECT_ALCHEMY_STAGE'] ?? '', env })

const accessToken = env['CONVEX_ACCESS_TOKEN']

if (accessToken === undefined || accessToken === '') {
  throw new Error('A Convex team access token is required.')
}

const credentials = Convex.fromValues({ accessToken: Redacted.make(accessToken) })

const verifyTeam = Effect.gen(function* verifyTeam() {
  const client = yield* HttpClient.HttpClient

  const response = yield* client.execute(
    HttpClientRequest.get('https://api.convex.dev/v1/token_details').pipe(
      HttpClientRequest.bearerToken(accessToken),
    ),
  )

  const body = yield* response.json

  const team = Schema.decodeUnknownOption(
    Schema.Struct({ type: Schema.Literal('teamToken'), teamId: Schema.Int }),
  )(body)

  if (
    response.status !== 200 ||
    Option.isNone(team) ||
    team.value.teamId.toString() !== target.teamId
  ) {
    return yield* Effect.die(
      new Error('Convex did not confirm the configured team for this token.'),
    )
  }

  return team.value.teamId
}).pipe(Effect.timeout('10 seconds'), Effect.orDie)

export default Alchemy.Stack(
  `affect-${target.accountId}-${target.teamId}-${String.toLowerCase(target.owner)}_${target.project}`,
  {
    providers: Layer.mergeAll(
      Cloudflare.providers(),
      GitHub.providers(),
      Convex.providers(credentials),
      Alchemy.RandomProvider(),
    ).pipe(Layer.provideMerge(FetchHttpClient.layer)),
    state: Cloudflare.state({ accountId: target.accountId }),
  },
  Effect.gen(function* stack() {
    const { stage } = yield* Alchemy.Stack
    const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment

    if (stage !== target.stage || accountId !== target.accountId) {
      return yield* Effect.die(
        new Error('Alchemy stage or Cloudflare account differs from the requested target.'),
      )
    }

    yield* verifyTeam

    const zone = yield* Cloudflare.Zone.findZoneByName({ accountId, name: target.zone }).pipe(
      Effect.orDie,
    )

    if (zone?.id !== target.zoneId) {
      return yield* Effect.die(
        new Error('Cloudflare did not confirm the zone name and ID for this account.'),
      )
    }

    const posthogHost = yield* Config.option(Config.String('AFFECT_POSTHOG_HOST'))
    const posthogKey = yield* Config.option(Config.String('AFFECT_POSTHOG_KEY'))

    if (Option.isSome(posthogHost) !== Option.isSome(posthogKey)) {
      return yield* Effect.die(
        new Error('Set both AFFECT_POSTHOG_HOST and AFFECT_POSTHOG_KEY, or omit both.'),
      )
    }

    const senderName = yield* Config.option(Config.String('AFFECT_EMAIL_FROM_NAME'))

    const previewAllowlist = target.production ? '' : yield* Config.String('AFFECT_PREVIEW_EMAILS')

    const previewEmails = target.production
      ? []
      : Arr.map(String.trim)(String.split(previewAllowlist, ','))

    if (
      !Schema.is(
        Schema.Array(Schema.String.check(Schema.isPattern(/^[^\s@*,]+@[^\s@*,]+\.[^\s@*,]+$/u))),
      )(previewEmails)
    ) {
      return yield* Effect.die(
        new Error('AFFECT_PREVIEW_EMAILS must contain full email addresses.'),
      )
    }

    if (target.production) {
      yield* GitHub.Repository('Repository', {
        owner: target.owner,
        name: target.project,
        visibility: 'private',
        description: target.repositoryDescription,
        hasProjects: false,
        hasWiki: false,
        defaultBranch: 'main',
        allowSquashMerge: true,
        allowMergeCommit: false,
        allowRebaseMerge: false,
        deleteBranchOnMerge: true,
      })
    }

    const sender = target.production
      ? yield* Cloudflare.Email.SendingSubdomain('Mail', {
          zoneId: target.zoneId,
          name: target.mailDomain,
          previewEnabled: false,
        }).pipe(Alchemy.RemovalPolicy.retain())
      : yield* Cloudflare.Email.SendingSubdomain.ref('Mail', { stage: 'prod' })

    const convexProject = target.production
      ? yield* Convex.Project('Project', { name: target.project })
      : yield* Convex.Project.ref('Project', { stage: 'prod' })

    const emailToken = yield* Cloudflare.ApiToken.AccountApiToken('EmailToken', {
      name: `affect-${target.worker}-email`,
      accountId,
      policies: [
        {
          effect: 'allow',
          permissionGroups: ['Email Sending Write'],
          resources: { [`com.cloudflare.api.account.${accountId}`]: '*' },
        },
      ],
    })

    const authSecret = yield* Alchemy.makeRandom('AuthSecret')

    const backendEnv = {
      BETTER_AUTH_SECRET: authSecret,
      CLOUDFLARE_ACCOUNT_ID: accountId,
      CLOUDFLARE_API_TOKEN: emailToken.value,
      EMAIL_FROM: sender.name.pipe(mapOutput((domain) => `auth@${domain}`)),
      SITE_URL: target.origin,
      TRUSTED_ORIGINS: target.origin,
      POSTHOG_PROJECT_TOKEN: Redacted.make(Option.getOrElse(posthogKey, () => '')),
    }

    if (Option.isSome(posthogHost)) {
      Object.assign(backendEnv, { POSTHOG_HOST: posthogHost.value })
    }

    if (Option.isSome(senderName)) {
      Object.assign(backendEnv, { EMAIL_FROM_NAME: senderName.value })
    }

    const backend = yield* Convex.Deployment('Backend', {
      project: convexProject,
      ...(target.production
        ? { type: 'prod' as const }
        : { type: 'preview' as const, name: stage }),
      source: './convex',
      env: backendEnv,
    })

    const publicEnv = {
      VITE_SITE_URL: target.origin,
      VITE_CONVEX_URL: backend.url,
      VITE_CONVEX_SITE_URL: backend.siteUrl,
    }

    if (Option.isSome(posthogHost) && Option.isSome(posthogKey)) {
      Object.assign(publicEnv, {
        VITE_POSTHOG_HOST: posthogHost.value,
        VITE_POSTHOG_KEY: posthogKey.value,
      })
    }

    const websiteConfig = {
      rootDir: './apps/web',
      name: target.worker,
      domain: { name: target.hostname, zoneId: target.zoneId },
      workersDev: { enabled: false, previewsEnabled: false },
      compatibility: { date: '2026-10-26', flags: ['nodejs_compat'] },
      memo: { lockfile: true },
      env: publicEnv,
    }

    const website = yield* Cloudflare.Website.Vite(
      'Website',
      target.production
        ? websiteConfig
        : {
            ...websiteConfig,
            access: {
              previews: false,
              policies: [
                {
                  decision: 'allow',
                  include: Arr.map((email: string) => ({ email }))(previewEmails),
                },
              ],
            },
          },
    )

    return {
      repository: `https://github.com/${target.repository}`,
      siteUrl: website.url,
      convexUrl: backend.url,
    }
  }),
)
