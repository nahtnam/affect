import { env } from 'node:process'

import * as Cloudflare from '@alchemy.run/cloudflare'
import * as GitHub from '@alchemy.run/github'
import * as Convex from '@samebase/alchemy-convex'
import * as Alchemy from 'alchemy'
import * as Command from 'alchemy/Command'
import { map as mapOutput } from 'alchemy/Output'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { Array as Arr, Effect, Layer, Option, Record, Redacted, Schema, String } from 'effect'

import { alchemyBindings, readAlchemyEnv } from './scripts/alchemy-env'
import {
  alchemyTarget,
  configuredAlchemyProject,
  workerIngressIssue,
} from './scripts/alchemy-target'
import { readOrgBindings } from './scripts/org-env'

const controllerRepository = env['AFFECT_ORG_REPOSITORY_ID']
const controller = controllerRepository !== undefined
const appSource = env['AFFECT_APP_SOURCE']
const artifactDir = env['AFFECT_ARTIFACT_DIR']
const revision = env['AFFECT_APP_REVISION']
const externalProject = env['AFFECT_PROJECT_NAME']
const project = controller ? externalProject : configuredAlchemyProject()

if (!controller && externalProject !== undefined && externalProject !== project) {
  throw new Error('The project slug must match app-config.ts.')
}

if (
  controller &&
  (!/^[1-9][0-9]*$/u.test(controllerRepository) ||
    appSource === undefined ||
    artifactDir === undefined ||
    revision === undefined)
) {
  throw new Error('The organization controller must supply an exact source and output directory.')
}

const appDomain = controller ? env['AFFECT_APP_DOMAIN'] : undefined

const target = alchemyTarget({
  project,
  stage: env['ALCHEMY_STAGE'] ?? '',
  env,
  domain: appDomain,
})

// The controller's Access email allowlist applies only to the edge policy.
const settings = readAlchemyEnv({
  env,
  target: controller ? { production: target.production, previewRecipients: [] } : target,
})

const bindings = readOrgBindings(controller ? env['AFFECT_RUNTIME_BINDINGS'] : undefined)
const redactBindings = Record.map((value: string) => Redacted.make(value))

const accessToken = env['CONVEX_ACCESS_TOKEN']

if (accessToken === undefined || accessToken === '') {
  throw new Error('A Convex team access token is required.')
}

const credentials = Convex.fromValues({ accessToken: Redacted.make(accessToken) })

const managedEmail = Effect.gen(function* managedEmail() {
  if (!target.production) {
    return yield* Effect.die(new Error('Only the production stack provisions email resources.'))
  }

  const sender = yield* Cloudflare.Email.SendingSubdomain('Mail', {
    zoneId: target.mailZone.zoneId,
    name: target.mailDomain,
    previewEnabled: false,
  }).pipe(Alchemy.RemovalPolicy.retain())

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

  if (target.production) {
    yield* verifyZone(target.mailZone)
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

const verifyWorkerIngress = Effect.gen(function* verifyWorkerIngress() {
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

  return yield* Cloudflare.Access.Application('PreviewAccess', {
    type: 'self_hosted',
    domain: target.hostname,
    allowedIdps: [idp.identityProviderId],
    autoRedirectToIdentity: true,
    policies: [{ decision: 'allow', ...policy }],
  })
})

const stackName = `affect-${target.accountId}-${target.teamId}-${String.toLowerCase(target.owner)}_${target.project}`

const stackIdentity = () => {
  const account = { accountId: target.accountId }

  if (controller) {
    return {
      name: `affect-org-${target.accountId}-${target.teamId}-${controllerRepository}`,
      state: { ...account, workerName: 'affect-org-state' },
    }
  }

  if (!target.production) {
    return {
      name: `${stackName}_preview`,
      state: { ...account, workerName: 'affect-preview-state' },
    }
  }

  return { name: stackName, state: account }
}

const identity = stackIdentity()

export default Alchemy.Stack(
  identity.name,
  {
    providers: Layer.mergeAll(
      Cloudflare.providers(),
      target.production && !controller ? GitHub.providers() : Layer.empty,
      controller ? Command.providers() : Layer.empty,
      Convex.providers(credentials),
      Alchemy.RandomProvider(),
    ).pipe(Layer.provideMerge(FetchHttpClient.layer)),
    state: Cloudflare.state(identity.state),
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

    if (target.production && !controller) {
      yield* GitHub.Repository('Repository', {
        owner: target.owner,
        name: target.project,
        visibility: 'private',
        description: target.repositoryDescription,
        hasIssues: false,
        hasProjects: false,
        hasWiki: false,
        defaultBranch: 'main',
        allowSquashMerge: true,
        allowMergeCommit: false,
        allowRebaseMerge: false,
        deleteBranchOnMerge: true,
      })
    }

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
      ...(controller && appSource !== undefined
        ? {
            rootDir: appSource,
            source: {
              path: './convex',
              command: [
                'node',
                new URL('scripts/org-sandbox.ts', import.meta.url).pathname,
                'backend',
              ],
            },
          }
        : { source: './convex' }),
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

    const build =
      controller && artifactDir !== undefined && revision !== undefined
        ? yield* Command.Build('WorkerBuild', {
            command: 'node scripts/org-sandbox.ts worker',
            env: { ...browserEnv, AFFECT_APP_REVISION: revision },
            outdir: artifactDir,
            memo: false,
            timeout: '15 minutes',
          }).pipe(Alchemy.RemovalPolicy.retain())
        : undefined

    const website =
      build === undefined
        ? yield* Cloudflare.Website.Vite('Website', {
            ...ingress,
            rootDir: './apps/web',
            memo: { lockfile: true },
            env: browserEnv,
          })
        : yield* Cloudflare.Worker('Website', {
            ...ingress,
            main: build.outdir.pipe(mapOutput((path) => `${path}/modules/server-worker.js`)),
            assets: build.outdir.pipe(mapOutput((path) => `${path}/assets`)),
            bundle: false,
            env: redactBindings(bindings.worker),
          })

    return {
      repository: `https://github.com/${target.repository}`,
      siteUrl: website.url,
      convexUrl: backend.url,
    }
  }),
)
