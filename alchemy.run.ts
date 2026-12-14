import { argv, env, exit } from 'node:process'
import { file } from 'bun'

import * as Cloudflare from '@alchemy.run/cloudflare'
import * as Convex from '@samebase/alchemy-convex'
import * as Alchemy from 'alchemy'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { map as mapOutput } from 'alchemy/Output'
import { State } from 'alchemy/State'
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
import {
  actionsTarget,
  checkedRequest,
  findActiveZoneId,
  workersDevSetup,
  workersSubdomain,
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

const github = request.close ? token('GH_TOKEN') : undefined

delete env['GH_TOKEN']

// Run this entry directly to validate inputs without loading state or calling providers.
// The native Alchemy CLI imports the module to deploy or destroy the stack.
if (import.meta.main) {
  exit(0)
}

const readApi = (origin: string, accessToken: string) =>
  Effect.fnUntraced(
    function* read(path: string, targetHint?: string) {
      const client = yield* HttpClient.HttpClient

      const response = yield* client.execute(
        HttpClientRequest.get(`${origin}/${path}`).pipe(HttpClientRequest.bearerToken(accessToken)),
      )

      const { status } = response

      if (status !== 200) {
        const failure = `Could not verify the deployment target with ${new URL(origin).hostname} (HTTP ${status}).`

        if (status === 401 || status === 403) {
          return yield* Effect.die(
            new Error(`${failure} Check the configured token's permissions and rate limits.`),
          )
        }

        if (status === 429 || status >= 500) {
          return yield* Effect.die(
            new Error(`${failure} Rerun the same job when the service recovers.`),
          )
        }

        return yield* Effect.die(
          new Error(targetHint === undefined ? failure : `${failure} ${targetHint}`),
        )
      }

      return yield* response.json
    },
    Effect.timeout('10 seconds'),
    Effect.catch(() =>
      Effect.die(
        new Error(`Could not verify the deployment target with ${new URL(origin).hostname}.`),
      ),
    ),
  )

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

// Read only the GitHub closure and provider identities needed to select the native stack.
const { stackName, legacyStack, domain, hostname } = await Effect.runPromise(
  Effect.gen(function* selectDeployment() {
    if (request.close && github !== undefined) {
      const live = yield* readApi('https://api.github.com', github)(request.path)

      if (!request.current(live)) {
        throw new Error('The pull request no longer matches this closure.')
      }
    }

    const team = yield* readApi('https://api.convex.dev/v1', convex)('token_details')

    const identity = Schema.decodeUnknownOption(
      Schema.Struct({
        type: Schema.Literal('teamToken'),
        teamId: Schema.Int.check(Schema.isGreaterThan(0)),
      }),
    )(team)

    if (Option.isNone(identity)) {
      throw new Error('Convex did not confirm a team for the deployment token.')
    }

    const stackIdentity = `${target.accountId}-${identity.value.teamId}-${target.repositoryId}`
    const readCloudflare = readApi('https://api.cloudflare.com/client/v4', cloudflare)

    const customDomain = target.production
      ? {
          name: target.hostname,
          zoneId: yield* findActiveZoneId({
            domain: target.hostname,
            accountId: target.accountId,
            readCloudflare,
          }).pipe(Effect.timeout('10 seconds')),
        }
      : null

    const originHost = request.close
      ? undefined
      : (customDomain?.name ??
        (yield* readCloudflare(
          `accounts/${target.accountId}/workers/subdomain`,
          workersDevSetup,
        ).pipe(
          Effect.map((body) => {
            const namespace = Schema.decodeUnknownOption(workersSubdomain)(body)
            const { result } = Option.getOrThrowWith(namespace, () => new Error(workersDevSetup))

            return `${target.worker}.${result.subdomain}.workers.dev`
          }),
        )))

    return {
      stackName: `affect-repo-${stackIdentity}`,
      legacyStack: `affect-org-${stackIdentity}`,
      domain: customDomain,
      hostname: originHost,
    }
  }).pipe(Effect.provide(FetchHttpClient.layer)),
)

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

const state = Layer.effectDiscard(
  Effect.gen(function* rejectLegacyDeployment() {
    const store = yield* Effect.flatten(State)

    if ((yield* store.listStages(legacyStack)).length > 0) {
      throw new Error(
        `Legacy Affect deployment state exists in ${legacyStack}. Keep using the original revision until those resources have been reviewed.`,
      )
    }
  }).pipe(Effect.orDie),
).pipe(
  Layer.provideMerge(
    Cloudflare.state({ accountId: target.accountId, workerName: 'affect-org-state' }).pipe(
      // The CLI's --yes also approves shared store provisioning. Keep previews read-only here.
      Layer.updateService(Alchemy.AlchemyContext, (context) => ({
        ...context,
        updateStateStore: target.production && context.updateStateStore === true,
      })),
    ),
  ),
  Layer.provide(config),
)

export default Alchemy.Stack(
  stackName,
  { providers, state },
  Effect.gen(function* stack() {
    const { accountId } = target

    if (hostname === undefined || settings === undefined || bindings === undefined) {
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
