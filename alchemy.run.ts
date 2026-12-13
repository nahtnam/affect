import { argv, env, exit } from 'node:process'
import { file } from 'bun'

import * as Cloudflare from '@alchemy.run/cloudflare'
import * as Convex from '@samebase/alchemy-convex'
import * as Alchemy from 'alchemy'
import { FetchHttpClient } from 'effect/http'
import { map as mapOutput } from 'alchemy/Output'
import {
  Array as Arr,
  ConfigProvider,
  Effect,
  Layer,
  Option,
  Record,
  Redacted,
  Schema,
} from 'effect'

import { appDomain } from './app-config'
import {
  readAlchemyAppBindings,
  alchemyBindings,
  alchemyEmailToken,
  readAlchemyEnv,
} from './scripts/alchemy-env'
import { checkedState, readApi, workerAbsent } from './scripts/alchemy-ci-apply'
import { previewProviders } from './scripts/alchemy-close'
import {
  actionsTarget,
  checkedRequest,
  findActiveZoneId,
  previewHostname,
  workerIngressIssue,
} from './scripts/alchemy-target'

const target = actionsTarget({ env, domain: appDomain })

delete env['ALCHEMY_ACCESS_EMAILS']

const request = checkedRequest({
  target,
  env,
  args: argv.slice(2),
  event: await file(env['GITHUB_EVENT_PATH'] ?? '').text(),
})

const token = (key: string) => {
  const value = env[key]

  if (value === undefined || value === '' || /[\s\p{Cc}]/u.test(value)) {
    throw new Error(`Set ${key} for this deployment.`)
  }

  return value
}

// Pass credentials through provider layers so build subprocesses cannot inherit them.
const cloudflare = token('ALCHEMY_CLOUDFLARE_API_TOKEN')
const convex = token('ALCHEMY_CONVEX_ACCESS_TOKEN')

delete env['ALCHEMY_CLOUDFLARE_API_TOKEN']

delete env['ALCHEMY_CONVEX_ACCESS_TOKEN']

// Discard the retired input even when inherited from the caller.
delete env['CLOUDFLARE_EMAIL_TOKEN']

const emailToken = target.production ? alchemyEmailToken(env) : undefined

delete env['APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN']

if (emailToken !== undefined && Redacted.value(emailToken) === cloudflare) {
  throw new Error(
    'Use a separate APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN for production email delivery.',
  )
}

const optionalSetting = (name: string) => (env[name] === '' ? undefined : env[name])

const settings = request.close
  ? undefined
  : readAlchemyEnv({
      env: {
        EMAIL_FROM_NAME: optionalSetting('EMAIL_FROM_NAME'),
        POSTHOG_HOST: optionalSetting('POSTHOG_HOST'),
        POSTHOG_KEY: optionalSetting('POSTHOG_KEY'),
      },
      production: target.production,
    })

const bindings = request.close
  ? undefined
  : readAlchemyAppBindings({
      env,
      legacyDeclarationExists: await file(new URL('.affect/env.json', import.meta.url)).exists(),
      production: target.production,
    })

const verifyClosure = request.close
  ? readApi({ origin: 'https://api.github.com', token: token('GH_TOKEN') })(request.path).pipe(
      Effect.flatMap((live) =>
        live.status === 200 && request.current(live.body)
          ? Effect.void
          : Effect.die(new Error('The pull request no longer matches this closure.')),
      ),
    )
  : undefined

delete env['GH_TOKEN']

// Run this entry directly to validate inputs without loading state or calling providers.
// The native Alchemy CLI imports the module to deploy or destroy the stack.
if (import.meta.main) {
  exit(0)
}

const readConvex = readApi({ origin: 'https://api.convex.dev/v1', token: convex })

const readCloudflare = readApi({
  origin: 'https://api.cloudflare.com/client/v4',
  token: cloudflare,
})

const readAccount = readApi({
  origin: `https://api.cloudflare.com/client/v4/accounts/${target.accountId}`,
  token: cloudflare,
})

if (verifyClosure !== undefined) {
  await Effect.runPromise(verifyClosure)
}

const publicPreview = !target.production && env['PUBLIC_PREVIEW'] === 'true'
const redactBindings = Record.map((value: string) => Redacted.make(value))

const managedEmail = Effect.fnUntraced(function* managedEmail(zoneId: string) {
  if (!target.production || emailToken === undefined) {
    return yield* Effect.die(new Error('Only the production stack provisions email resources.'))
  }

  const sender = yield* Cloudflare.Email.SendingSubdomain('Mail', {
    zoneId,
    name: target.mailDomain,
    previewEnabled: false,
  })

  return {
    sender: sender.name.pipe(mapOutput((domain) => `auth@${domain}`)),
    token: emailToken,
  }
})

const team = await Effect.runPromise(readConvex('token_details'))

const identity = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal('teamToken'),
    teamId: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
)(team.body)

if (team.status !== 200 || Option.isNone(identity)) {
  throw new Error('Convex did not confirm a team for the deployment token.')
}

const { teamId } = identity.value
const stackName = `affect-org-${target.accountId}-${teamId}-${target.repositoryId}`

const verifyWorkerIngress = Effect.fnUntraced(
  function* verifyWorkerIngress(hostname: string) {
    const [routes, script] = yield* Effect.all(
      [
        readAccount(`workers/domains?service=${target.worker}`),
        readAccount(`workers/scripts/${target.worker}/subdomain`),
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

    const absent = workerAbsent(script)

    if (
      routes.status !== 200 ||
      Option.isNone(domains) ||
      (domains.value.result_info?.total_pages ?? 1) > 1 ||
      (!target.production && domains.value.result.length > 0) ||
      (!absent && (script.status !== 200 || Option.isNone(flags)))
    ) {
      return yield* Effect.die(new Error('Cloudflare did not confirm the existing Worker routes.'))
    }

    const existingFlags = absent
      ? { enabled: false, previews_enabled: false }
      : Option.getOrThrow(flags).result

    const issue = workerIngressIssue({
      target: { production: target.production, hostname },
      workersDev: existingFlags,
      domains: domains.value.result,
    })

    if (issue !== null) {
      return yield* Effect.die(new Error(issue))
    }

    if (absent) {
      const response = yield* readAccount(`workers/scripts/${target.worker}/settings`)

      if (!workerAbsent(response)) {
        throw new Error('Cloudflare could not confirm whether the Worker exists.')
      }

      return yield* Effect.undefined
    }

    const scripts = yield* readAccount('workers/scripts')

    const listed = Schema.decodeUnknownOption(
      Schema.Struct({
        success: Schema.Literal(true),
        result: Schema.Array(
          Schema.Struct({
            id: Schema.String,
            tag: Schema.optionalKey(Schema.NullOr(Schema.String)),
            tags: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
          }),
        ),
      }),
    )(scripts.body)

    const worker = Option.isSome(listed)
      ? Arr.findFirst(listed.value.result, (item) => item.id === target.worker)
      : Option.none()

    const tags = [
      `alchemy:stack:${stackName}`,
      `alchemy:stage:${target.stage}`,
      'alchemy:id:Website',
    ]

    if (
      scripts.status !== 200 ||
      Option.isNone(worker) ||
      !Schema.is(Schema.NonEmptyString)(worker.value.tag) ||
      !Arr.every<string>((tag) => Arr.contains(worker.value.tags ?? [], tag))(tags)
    ) {
      throw new Error('Could not establish ownership of the existing Worker.')
    }

    return worker.value.tag
  },
  Effect.timeout('10 seconds'),
  Effect.orDie,
)

const verifyCustomHostname = Effect.fnUntraced(
  function* verifyCustomHostname(hostname: string, zoneId: string) {
    const domains = yield* readAccount(`workers/domains?hostname=${hostname}`)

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
        binding.service !== target.worker ||
        binding.zone_id !== zoneId
      ) {
        return yield* Effect.die(
          new Error('The hostname is already bound to a different Worker or zone.'),
        )
      }

      return yield* Effect.void
    }

    const dns = yield* readCloudflare(`zones/${zoneId}/dns_records?name=${hostname}`)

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
  },
  Effect.timeout('10 seconds'),
  Effect.orDie,
)

const previewAccess = Effect.fnUntraced(function* previewAccess(hostname: string) {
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
    domain: hostname,
    allowedIdps: [idp.identityProviderId],
    autoRedirectToIdentity: true,
    policies: publicPreview
      ? [{ decision: 'bypass', include: ['everyone'] }]
      : [{ decision: 'allow', include }],
  })
})

// Validate the read-only target before constructing any provisionable state store.
const domain = target.production
  ? {
      name: target.hostname,
      zoneId: await Effect.runPromise(
        findActiveZoneId({
          domain: target.hostname,
          accountId: target.accountId,
          readCloudflare,
        }).pipe(Effect.timeout('10 seconds')),
      ),
    }
  : null

const hostname =
  domain?.name ??
  previewHostname({
    worker: target.worker,
    response: await Effect.runPromise(readAccount('workers/subdomain')),
  })

const workerId = await Effect.runPromise(verifyWorkerIngress(hostname))

if (domain !== null) {
  await Effect.runPromise(verifyCustomHostname(hostname, domain.zoneId))
}

const config = ConfigProvider.layer(
  ConfigProvider.fromEnv({
    env: {
      CI: 'true',
      CLOUDFLARE_API_TOKEN: cloudflare,
      CLOUDFLARE_ACCOUNT_ID: target.accountId,
    },
  }),
)

const providers = Layer.mergeAll(
  Cloudflare.providers(),
  Convex.providers(Convex.fromValues({ accessToken: Redacted.make(convex) })),
  Alchemy.RandomProvider(),
).pipe(Layer.provideMerge(FetchHttpClient.layer), Layer.provide(config))

export default Alchemy.Stack(
  stackName,
  {
    providers: target.production
      ? providers
      : previewProviders({ readAccount, worker: target.worker, close: request.close }).pipe(
          Layer.provideMerge(providers),
        ),
    state: checkedState({
      target,
      teamId,
      hostname,
      zoneId: domain?.zoneId,
      workerId,
      verifyClosure,
      readConvex,
      readCloudflare,
      readAccount,
    }).pipe(Layer.provide(config)),
  },
  Effect.gen(function* stack() {
    const { accountId } = target

    if (settings === undefined || bindings === undefined) {
      throw new Error('Deploy requires application bindings.')
    }

    const productionEmail = domain === null ? undefined : yield* managedEmail(domain.zoneId)

    const convexProject = target.production
      ? yield* Convex.Project('Project', { name: target.project })
      : yield* Convex.Project.ref('Project', { stage: 'prod' })

    const authSecret = yield* Alchemy.makeRandom('AuthSecret')

    const { backendEnv, publicEnv } = alchemyBindings({
      settings,
      outputs: {
        origin: `https://${hostname}`,
        accountId,
        authSecret,
        email: productionEmail,
      },
    })

    const backend = yield* Convex.Deployment('Backend', {
      project: target.production ? convexProject : { projectId: convexProject.projectId },
      ...(target.production
        ? { type: 'prod' as const }
        : { type: 'preview' as const, name: target.stage }),
      source: './convex',
      env: { ...backendEnv, ...redactBindings(bindings.convex) },
    })

    const access = yield* previewAccess(hostname)

    // Referencing the Access output sequences route enablement after its policy is applied.
    const workersDevEnabled = access?.applicationId.pipe(mapOutput(() => true)) ?? true

    const ingress = {
      name: target.worker,
      domain,
      workersDev: {
        enabled: !target.production && workersDevEnabled,
        previewsEnabled: false,
      },
      compatibility: { date: '2026-10-26', flags: ['nodejs_compat'] },
    }

    const browserEnv = publicEnv({ convexUrl: backend.url, convexSiteUrl: backend.siteUrl })

    const website = yield* Cloudflare.Website.Vite('Website', {
      ...ingress,
      rootDir: './apps/web',
      memo: { include: ['**/*', '../../app-config.ts'], lockfile: true },
      env: { ...browserEnv, ...redactBindings(bindings.worker) },
    })

    return {
      repository: `https://github.com/${target.repository}`,
      siteUrl: website.url,
      convexUrl: backend.url,
    }
  }).pipe(
    Alchemy.AdoptPolicy.adopt(false),
    target.production ? Alchemy.RemovalPolicy.protect() : Alchemy.RemovalPolicy.destroy(),
  ),
)
