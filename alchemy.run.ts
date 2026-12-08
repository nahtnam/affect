import { env } from 'node:process'
import { file } from 'bun'

import * as Cloudflare from '@alchemy.run/cloudflare'
import * as Convex from '@samebase/alchemy-convex'
import * as Alchemy from 'alchemy'
import { map as mapOutput } from 'alchemy/Output'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { Array as Arr, Effect, Layer, Option, Record, Redacted, Schema } from 'effect'

import { appDomain } from './app-config'
import {
  alchemyAppBindings,
  alchemyBindings,
  alchemyEmailToken,
  readAlchemyEnv,
} from './scripts/alchemy-env'
import { actionsTarget, workerIngressIssue } from './scripts/alchemy-target'

const target = actionsTarget({ env, domain: appDomain })

// Unconfigured GitHub Actions expressions arrive as empty strings.
const optionalSetting = (name: string) => (env[name] === '' ? undefined : env[name])

const settings = readAlchemyEnv({
  env: {
    AFFECT_EMAIL_FROM_NAME: optionalSetting('AFFECT_EMAIL_FROM_NAME'),
    AFFECT_POSTHOG_HOST: optionalSetting('AFFECT_POSTHOG_HOST'),
    AFFECT_POSTHOG_KEY: optionalSetting('AFFECT_POSTHOG_KEY'),
  },
  // The Access sign-in list only grants access at Cloudflare.
  production: target.production,
})

const declarationFile = file(new URL('.affect/env.json', import.meta.url))

const bindings = alchemyAppBindings({
  declarations: (await declarationFile.exists()) ? await declarationFile.text() : undefined,
  values: optionalSetting('AFFECT_APP_SECRETS'),
  production: target.production,
})

const redactBindings = Record.map((value: string) => Redacted.make(value))

const accessToken = env['CONVEX_ACCESS_TOKEN']

if (accessToken === undefined || accessToken === '') {
  throw new Error('A Convex team access token is required.')
}

if (optionalSetting('CLOUDFLARE_API_TOKEN') === undefined) {
  throw new Error('A Cloudflare API token is required.')
}

const credentials = Convex.fromValues({ accessToken: Redacted.make(accessToken) })

const emailToken = target.production ? alchemyEmailToken(env) : undefined

const managedEmail = Effect.gen(function* managedEmail() {
  if (!target.production || emailToken === undefined) {
    return yield* Effect.die(new Error('Only the production stack provisions email resources.'))
  }

  const sender = yield* Cloudflare.Email.SendingSubdomain('Mail', {
    zoneId: target.routing.zoneId,
    name: target.mailDomain,
    previewEnabled: false,
  }).pipe(Alchemy.RemovalPolicy.retain())

  return {
    sender: sender.name.pipe(mapOutput((domain) => `auth@${domain}`)),
    token: emailToken,
  }
})

const projectResource = Effect.gen(function* projectResource() {
  if (!target.production) {
    return yield* Convex.Project('PreviewProject', {
      name: target.worker,
      deploymentType: 'dev',
    })
  }

  return yield* Convex.Project('Project', { name: target.project })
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

  const request = HttpClientRequest.get(`https://api.cloudflare.com/client/v4/${path}`)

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

const accountEndpoint = (path: string) => `accounts/${target.accountId}/${path}`

const verifyZone = Effect.fnUntraced(function* verifyZone({
  zone,
  zoneId,
}: {
  zone: string
  zoneId: string
}) {
  const observed = yield* Cloudflare.Zone.findZoneByName({
    accountId: target.accountId,
    name: zone,
  })

  if (observed?.id !== zoneId) {
    return yield* Effect.die(
      new Error('Cloudflare did not confirm the configured DNS zone for this account.'),
    )
  }

  return yield* Effect.void
})

const verifyRouting = Effect.gen(function* verifyRouting() {
  const { routing } = target

  if (routing.kind === 'custom') {
    return yield* verifyZone(routing)
  }

  const { status, body } = yield* readCloudflare(accountEndpoint('workers/subdomain'))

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

const verifyWorkerIngress = Effect.gen(function* verifyWorkerIngress() {
  const [routes, script] = yield* Effect.all(
    [
      readCloudflare(accountEndpoint(`workers/domains?service=${target.worker}`)),
      readCloudflare(accountEndpoint(`workers/scripts/${target.worker}/subdomain`)),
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
    return yield* Effect.die(new Error('Cloudflare did not confirm the existing Worker routes.'))
  }

  const existingFlags = absent
    ? { enabled: false, previews_enabled: false }
    : Option.getOrThrow(flags).result

  const issue = workerIngressIssue({
    target,
    workersDev: existingFlags,
    domains: domains.value.result,
  })

  if (issue !== null) {
    return yield* Effect.die(new Error(issue))
  }

  return yield* Effect.void
}).pipe(Effect.timeout('10 seconds'), Effect.orDie)

const verifyCustomHostname = Effect.gen(function* verifyCustomHostname() {
  if (target.routing.kind !== 'custom') {
    return yield* Effect.void
  }

  const { hostname, worker, routing } = target
  const domains = yield* readCloudflare(accountEndpoint(`workers/domains?hostname=${hostname}`))

  const attached = Schema.decodeUnknownOption(
    Schema.Struct({
      success: Schema.Literal(true),
      result: Schema.Array(
        Schema.Struct({
          hostname: Schema.String,
          service: Schema.String,
          zone_id: Schema.String,
        }),
      ),
    }),
  )(domains.body)

  if (domains.status !== 200 || Option.isNone(attached)) {
    return yield* Effect.die(new Error('Cloudflare did not confirm the hostname ownership.'))
  }

  if (attached.value.result.length > 0) {
    const [binding] = attached.value.result

    if (
      attached.value.result.length !== 1 ||
      binding?.hostname !== hostname ||
      binding.service !== worker ||
      binding.zone_id !== routing.zoneId
    ) {
      return yield* Effect.die(
        new Error('The hostname is already bound to a different Worker or zone.'),
      )
    }

    return yield* Effect.void
  }

  const dns = yield* readCloudflare(`zones/${routing.zoneId}/dns_records?name=${hostname}`)

  const records = Schema.decodeUnknownOption(
    Schema.Struct({
      success: Schema.Literal(true),
      result: Schema.Array(Schema.Struct({ type: Schema.String })),
      result_info: Schema.Struct({ total_pages: Schema.Int }),
    }),
  )(dns.body)

  if (
    dns.status !== 200 ||
    Option.isNone(records) ||
    records.value.result_info.total_pages > 1 ||
    Arr.some<{ type: string }>(({ type }) => ['A', 'AAAA', 'CNAME'].includes(type))(
      records.value.result,
    )
  ) {
    return yield* Effect.die(
      new Error('Choose an unused hostname with no existing A, AAAA, or CNAME records.'),
    )
  }

  return yield* Effect.void
}).pipe(Effect.timeout('10 seconds'), Effect.orDie)

const previewAccess = Effect.gen(function* previewAccess() {
  if (target.production) {
    return null
  }

  const { previewAccess: access } = target

  // Read the existing account identity provider before enabling the public route.
  const idp = Cloudflare.Access.IdentityProvider.lookup({
    type: access.kind === 'cloudflare' ? 'cloudflare' : 'onetimepin',
  })

  const include =
    access.kind === 'email'
      ? Arr.map((email: string) => ({ email }))(access.emails)
      : [{ cloudflareAccountMember: target.accountId }]

  return yield* Cloudflare.Access.Application('PreviewAccess', {
    type: 'self_hosted',
    domain: target.hostname,
    allowedIdps: [idp.identityProviderId],
    autoRedirectToIdentity: true,
    policies: [{ decision: 'allow', include }],
  })
})

// Keep the existing state key for a repository regardless of what invokes Actions.
export default Alchemy.Stack(
  `affect-org-${target.accountId}-${target.teamId}-${target.repositoryId}`,
  {
    providers: Layer.mergeAll(
      Cloudflare.providers(),
      Convex.providers(credentials),
      Alchemy.RandomProvider(),
    ).pipe(Layer.provideMerge(FetchHttpClient.layer)),
    state: Cloudflare.state({ accountId: target.accountId, workerName: 'affect-org-state' }),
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
    yield* verifyWorkerIngress
    yield* verifyCustomHostname

    const productionEmail = target.production ? yield* managedEmail : undefined
    const convexProject = yield* projectResource
    const authSecret = yield* Alchemy.makeRandom('AuthSecret')

    const { backendEnv, publicEnv } = alchemyBindings({
      settings,
      outputs: {
        origin: target.origin,
        accountId,
        authSecret,
        email: productionEmail,
      },
    })

    const backend = yield* Convex.Deployment('Backend', {
      project: convexProject,
      ...(target.production
        ? { type: 'prod' as const }
        : { type: 'preview' as const, name: stage }),
      source: './convex',
      env: { ...backendEnv, ...redactBindings(bindings.convex) },
    })

    const access = yield* previewAccess
    const { routing } = target

    // Referencing the Access output sequences route enablement after its policy is applied.
    const workersDevEnabled = access?.applicationId.pipe(mapOutput(() => true)) ?? true

    const ingress = {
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
    }

    const browserEnv = publicEnv({ convexUrl: backend.url, convexSiteUrl: backend.siteUrl })

    const website = yield* Cloudflare.Website.Vite('Website', {
      ...ingress,
      rootDir: './apps/web',
      memo: { lockfile: true },
      env: { ...browserEnv, ...redactBindings(bindings.worker) },
    })

    return {
      repository: `https://github.com/${target.repository}`,
      siteUrl: website.url,
      convexUrl: backend.url,
    }
  }),
)
