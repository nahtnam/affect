import { env } from 'node:process'

import * as Cloudflare from '@alchemy.run/cloudflare'
import * as GitHub from '@alchemy.run/github'
import * as Convex from '@samebase/alchemy-convex'
import * as Alchemy from 'alchemy'
import { map as mapOutput } from 'alchemy/Output'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { Array as Arr, Config, Effect, Layer, Option, Redacted, Schema, String } from 'effect'

import { alchemyTarget, isAlchemyEmailAddress, previewIngressIssue } from './scripts/alchemy-target'

const project = env['AFFECT_PROJECT_NAME']
const target = alchemyTarget({ project, stage: env['AFFECT_ALCHEMY_STAGE'] ?? '', env })

const accessToken = env['CONVEX_ACCESS_TOKEN']

if (accessToken === undefined || accessToken === '') {
  throw new Error('A Convex team access token is required.')
}

const credentials = Convex.fromValues({ accessToken: Redacted.make(accessToken) })

const rehearsalMail = () => {
  const sender = env['AFFECT_REHEARSAL_EMAIL_FROM']
  const token = String.trim(env['AFFECT_REHEARSAL_EMAIL_TOKEN'] ?? '')

  if (!isAlchemyEmailAddress(sender) || token === '') {
    throw new Error('A rehearsal needs a verified sender address and an Email Sending token.')
  }

  return { sender, token: Redacted.make(token) }
}

const rehearsalEmail = target.rehearsal ? rehearsalMail() : undefined

const managedEmail = Effect.gen(function* managedEmail() {
  const sender = target.production
    ? yield* Cloudflare.Email.SendingSubdomain('Mail', {
        zoneId: target.routing.zoneId,
        name: target.mailDomain,
        previewEnabled: false,
      }).pipe(Alchemy.RemovalPolicy.retain())
    : yield* Cloudflare.Email.SendingSubdomain.ref('Mail', { stage: 'prod' })

  const emailToken = yield* Cloudflare.ApiToken.AccountApiToken('EmailToken', {
    name: `affect-${target.worker}-email`,
    accountId: target.accountId,
    policies: [
      {
        effect: 'allow',
        permissionGroups: ['Email Sending Write'],
        resources: { [`com.cloudflare.api.account.${target.accountId}`]: '*' },
      },
    ],
  })

  return {
    sender: sender.name.pipe(mapOutput((domain) => `auth@${domain}`)),
    token: emailToken.value,
  }
})

const projectResource = Effect.gen(function* projectResource() {
  if (target.rehearsal) {
    return yield* Convex.Project('RehearsalProject', {
      name: target.worker,
      deploymentType: 'dev',
    })
  }

  return target.production
    ? yield* Convex.Project('Project', { name: target.project })
    : yield* Convex.Project.ref('Project', { stage: 'prod' })
})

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

const readCloudflare = Effect.fnUntraced(function* readCloudflare(path: string) {
  const auth = yield* Cloudflare.CloudflareEnvironment.current
  const client = yield* HttpClient.HttpClient

  const request = HttpClientRequest.get(
    `https://api.cloudflare.com/client/v4/accounts/${target.accountId}/${path}`,
  )

  const authorized =
    auth.type === 'apiKey'
      ? request.pipe(
          HttpClientRequest.setHeaders({
            'X-Auth-Email': Redacted.value(auth.email),
            'X-Auth-Key': Redacted.value(auth.apiKey),
          }),
        )
      : request.pipe(
          HttpClientRequest.bearerToken(
            Redacted.value(auth.type === 'oauth' ? auth.accessToken : auth.apiToken),
          ),
        )

  const response = yield* client.execute(authorized)
  const body = yield* response.json

  return { status: response.status, body }
})

const verifyRouting = Effect.gen(function* verifyRouting() {
  const { routing } = target

  if (routing.kind === 'custom') {
    const zone = yield* Cloudflare.Zone.findZoneByName({
      accountId: target.accountId,
      name: routing.zone,
    })

    if (zone?.id !== routing.zoneId) {
      return yield* Effect.die(
        new Error('Cloudflare did not confirm the configured DNS zone for this account.'),
      )
    }

    return yield* Effect.void
  }

  const { status, body } = yield* readCloudflare('workers/subdomain')

  const observed = Schema.decodeUnknownOption(
    Schema.Struct({
      success: Schema.Literal(true),
      result: Schema.Struct({ subdomain: Schema.String }),
    }),
  )(body)

  if (
    status !== 200 ||
    Option.isNone(observed) ||
    observed.value.result.subdomain !== routing.subdomain
  ) {
    return yield* Effect.die(
      new Error(
        'AFFECT_WORKERS_SUBDOMAIN must match the configured workers.dev account namespace.',
      ),
    )
  }

  return yield* Effect.void
}).pipe(Effect.timeout('10 seconds'), Effect.orDie)

const verifyPreviewIngress = Effect.gen(function* verifyPreviewIngress() {
  if (target.production) {
    return yield* Effect.void
  }

  const [routes, script] = yield* Effect.all(
    [
      readCloudflare(`workers/domains?service=${target.worker}`),
      readCloudflare(`workers/scripts/${target.worker}/subdomain`),
    ],
    { concurrency: 2 },
  )

  const domains = Schema.decodeUnknownOption(
    Schema.Struct({
      success: Schema.Literal(true),
      result: Schema.Array(
        Schema.Struct({
          hostname: Schema.String,
          previews_enabled: Schema.optionalKey(Schema.Boolean),
        }),
      ),
      result_info: Schema.optionalKey(
        Schema.Struct({ total_pages: Schema.optionalKey(Schema.Int) }),
      ),
    }),
  )(routes.body)

  const flags = Schema.decodeUnknownOption(
    Schema.Struct({
      success: Schema.Literal(true),
      result: Schema.Struct({ enabled: Schema.Boolean, previews_enabled: Schema.Boolean }),
    }),
  )(script.body)

  const failure = Schema.decodeUnknownOption(
    Schema.Struct({ errors: Schema.Array(Schema.Struct({ code: Schema.Int })) }),
  )(script.body)

  const absent =
    script.status === 404 &&
    Option.isSome(failure) &&
    Arr.some<{ code: number }>(({ code }) => code === 10_007)(failure.value.errors)

  if (
    routes.status !== 200 ||
    Option.isNone(domains) ||
    (domains.value.result_info?.total_pages ?? 1) > 1 ||
    (!absent && (script.status !== 200 || Option.isNone(flags)))
  ) {
    return yield* Effect.die(new Error('Cloudflare did not confirm the existing preview routes.'))
  }

  const existingFlags = absent
    ? { enabled: false, previews_enabled: false }
    : Option.getOrThrow(flags).result

  const issue = previewIngressIssue({
    target,
    workersDev: existingFlags,
    domains: domains.value.result,
  })

  if (issue !== null) {
    return yield* Effect.die(new Error(issue))
  }

  return yield* Effect.void
}).pipe(Effect.timeout('10 seconds'), Effect.orDie)

const previewAccess = Effect.gen(function* previewAccess() {
  const { previewAccess: access } = target

  if (access === undefined || access.kind === 'public') {
    return null
  }

  // Read an existing IdP. Application deploys should not change account login settings.
  const idp = Cloudflare.Access.IdentityProvider.lookup({
    type: access.kind === 'cloudflare' ? 'cloudflare' : 'onetimepin',
  })

  const membership = { cloudflareAccountMember: target.accountId }
  const emailRules = Arr.map((email: string) => ({ email }))(access.emails)

  const policy =
    access.kind === 'email'
      ? { include: emailRules }
      : {
          include: emailRules.length === 0 ? [membership] : emailRules,
          require: emailRules.length === 0 ? [] : [membership],
        }

  return yield* Cloudflare.Access.Application(
    target.rehearsal ? 'RehearsalAccess' : 'PreviewAccess',
    {
      type: 'self_hosted',
      domain: target.hostname,
      allowedIdps: [idp.identityProviderId],
      autoRedirectToIdentity: true,
      policies: [{ decision: 'allow', ...policy }],
    },
  )
})

const stackName = `affect-${target.accountId}-${target.teamId}-${String.toLowerCase(target.owner)}_${target.project}`

export default Alchemy.Stack(
  target.rehearsal ? `${stackName}_rehearsal` : stackName,
  {
    providers: Layer.mergeAll(
      Cloudflare.providers(),
      target.rehearsal ? Layer.empty : GitHub.providers(),
      Convex.providers(credentials),
      Alchemy.RandomProvider(),
    ).pipe(Layer.provideMerge(FetchHttpClient.layer)),
    state: Cloudflare.state(
      target.rehearsal
        ? { accountId: target.accountId, workerName: 'affect-rehearsal-state' }
        : { accountId: target.accountId },
    ),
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
    yield* verifyRouting
    yield* verifyPreviewIngress

    const posthogHost = yield* Config.option(Config.String('AFFECT_POSTHOG_HOST'))
    const posthogKey = yield* Config.option(Config.String('AFFECT_POSTHOG_KEY'))

    if (Option.isSome(posthogHost) !== Option.isSome(posthogKey)) {
      return yield* Effect.die(
        new Error('Set both AFFECT_POSTHOG_HOST and AFFECT_POSTHOG_KEY, or omit both.'),
      )
    }

    const senderName = yield* Config.option(Config.String('AFFECT_EMAIL_FROM_NAME'))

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

    const emailSettings = rehearsalEmail ?? (yield* managedEmail)
    const convexProject = yield* projectResource

    const authSecret = yield* Alchemy.makeRandom('AuthSecret')

    const backendEnv = {
      BETTER_AUTH_SECRET: authSecret,
      CLOUDFLARE_ACCOUNT_ID: accountId,
      CLOUDFLARE_API_TOKEN: emailSettings.token,
      EMAIL_FROM: emailSettings.sender,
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

    const access = yield* previewAccess
    const { routing } = target

    // Referencing the Access output sequences route enablement after its policy is applied.
    const workersDevEnabled = access?.applicationId.pipe(mapOutput(() => true)) ?? true

    const website = yield* Cloudflare.Website.Vite('Website', {
      rootDir: './apps/web',
      name: target.worker,
      domain:
        routing.kind === 'custom'
          ? { name: access?.domain ?? target.hostname, zoneId: routing.zoneId }
          : null,
      workersDev: {
        enabled: routing.kind === 'workers.dev' && workersDevEnabled,
        previewsEnabled: false,
      },
      compatibility: { date: '2026-10-26', flags: ['nodejs_compat'] },
      memo: { lockfile: true },
      env: publicEnv,
    })

    return {
      repository: `https://github.com/${target.repository}`,
      siteUrl: website.url,
      convexUrl: backend.url,
    }
  }),
)
