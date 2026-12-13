import * as Cloudflare from '@alchemy.run/cloudflare'
import { AlchemyContext, Stack } from 'alchemy'
import { State } from 'alchemy/State'
import type { PersistedState, ResourceState, StateService } from 'alchemy/State'
import { Effect, Layer, Option, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import type { actionsTarget } from './alchemy-target'

export const readApi = ({ origin, token }: { origin: string; token: string }) =>
  Effect.fnUntraced(
    function* read(path: string) {
      const client = yield* HttpClient.HttpClient

      const response = yield* client.execute(
        HttpClientRequest.get(`${origin}/${path}`).pipe(HttpClientRequest.bearerToken(token)),
      )

      const body = yield* response.json

      return { status: response.status, body }
    },
    Effect.timeout('10 seconds'),
    Effect.provide(FetchHttpClient.layer),
    Effect.catch(() => Effect.die(new Error('Could not verify deployment identity.'))),
  )

export type ReadApi = ReturnType<typeof readApi>

const refuse = () =>
  new Error(
    'Unrecognized, incomplete, or unowned Alchemy state. Verify the physical IDs against this stage before retrying. Do not adopt by name.',
  )

const id = Schema.Int.check(Schema.isGreaterThan(0))
const name = Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u))
const absent = Schema.optional(Schema.Never)
const empty = Schema.optional(Schema.Array(Schema.Never))

const metadata = (fqn: string, type: string) =>
  Schema.Struct({
    fqn: Schema.Literal(fqn),
    logicalId: Schema.Literal(fqn),
    resourceType: Schema.Literal(type),
    kind: Schema.optionalKey(Schema.Literal('resource')),
    providerMode: Schema.optional(Schema.Literal('live')),
    instanceId: Schema.NonEmptyString,
    namespace: absent,
    adopting: absent,
    adoptionBlocked: absent,
    // beta.87 checkpoints these dependents before their upstream Outputs resolve.
    propsIncomplete:
      fqn === 'Backend' || fqn === 'Website' ? Schema.optional(Schema.Literal(true)) : absent,
    deleteFirst: absent,
    bindings: Schema.Array(Schema.Unknown),
    downstream: Schema.Array(Schema.String),
    status: Schema.Literals(['creating', 'created', 'updated', 'updating', 'deleting']),
  })

const interruptedCreate = (row: ResourceState) =>
  row.status === 'creating' || (row.status === 'deleting' && row.attr === undefined)

// Updating rows hold the previous successful attributes alongside the requested props.
// Only an ordinary retry may use them. Never resume adoption or replacement cleanup.
const owned = <A>(
  row: PersistedState | undefined,
  fqn: string,
  type: string,
  props: Schema.ConstraintDecoder<unknown>,
  attr: Schema.Schema<A> & Schema.ConstraintDecoder<A>,
  close: boolean,
) => {
  const identity = Schema.Struct({ props, attr })

  if (
    row === undefined ||
    row.kind === 'action' ||
    !Schema.is(metadata(fqn, type))(row) ||
    (!close && row.status === 'deleting') ||
    (row.status !== 'updating' && 'old' in row) ||
    (interruptedCreate(row) && row.providerVersion !== 0)
  ) {
    throw refuse()
  }

  if (interruptedCreate(row) && row.attr === undefined) {
    if (!Schema.is(Schema.Struct({ props }))(row)) {
      throw refuse()
    }

    return row.attr
  }

  const parsed = Schema.decodeUnknownOption(identity)(row)

  if (row.propsIncomplete === true || Option.isNone(parsed)) {
    throw refuse()
  }

  if (row.status === 'updating') {
    const previous = Schema.decodeOption(identity)(row.old)

    if (
      Option.isNone(previous) ||
      !Schema.toEquivalence(attr)(previous.value.attr, parsed.value.attr)
    ) {
      throw refuse()
    }
  }

  return parsed.value.attr
}

type Target = ReturnType<typeof actionsTarget>

type Stage = {
  target: Target
  teamId: number
  hostname: string
  zoneId: string | undefined
  workerId: string | undefined
  verifyClosure: Effect.Effect<void> | undefined
  readConvex: ReadApi
  readAccount: ReadApi
}

const projectIdentity = (row: PersistedState | undefined, target: Target, teamId: number) => {
  const project = Schema.Literal(target.project)

  if (row?.status === 'creating' && (!target.production || row.removalPolicy !== 'protect')) {
    throw refuse()
  }

  return owned(
    row,
    'Project',
    'Convex.Project',
    Schema.Struct({
      name: project,
      slug: absent,
      deploymentType: absent,
      deploymentRegion: absent,
    }),
    Schema.Struct({
      name: project,
      teamId: Schema.Literal(teamId),
      projectId: id,
      prodDeploymentName: name,
    }),
    false,
  )
}

export const workerAbsent = ({ status, body }: { status: number; body: unknown }) =>
  status === 404 &&
  Schema.is(
    Schema.Struct({
      success: Schema.Literal(false),
      errors: Schema.Tuple([Schema.Struct({ code: Schema.Literal(10_007) })]),
    }),
  )(body)

export const accessAbsent = Effect.fnUntraced(function* accessAbsent(
  readAccount: ReadApi,
  hostname: string,
  applicationId: string,
  aud: string,
) {
  const { status, body } = yield* readAccount(`access/apps/${applicationId}`)

  if (
    status === 404 &&
    Schema.is(
      Schema.Struct({
        success: Schema.Literal(false),
        errors: Schema.Tuple([
          Schema.Struct({ message: Schema.String.check(Schema.isPattern(/unknown_application/u)) }),
        ]),
      }),
    )(body)
  ) {
    return true
  }

  const domain = Schema.Literal(hostname)

  if (
    status !== 200 ||
    !Schema.is(
      Schema.Struct({
        success: Schema.Literal(true),
        result: Schema.Struct({
          id: Schema.Literal(applicationId),
          aud: Schema.Literal(aud),
          type: Schema.Literal('self_hosted'),
          domain,
          destinations: Schema.optionalKey(
            Schema.NullOr(
              Schema.Array(Schema.Struct({ type: Schema.Literal('public'), uri: domain })),
            ),
          ),
        }),
      }),
    )(body)
  ) {
    throw refuse()
  }

  return false
})

export const previewAbsent = Effect.fnUntraced(function* previewAbsent(
  readConvex: ReadApi,
  stage: string,
  projectId: number,
  deployment: string,
) {
  const { status, body } = yield* readConvex(`deployments/${deployment}`)

  if (status === 404) {
    return true
  }

  if (
    status !== 200 ||
    !Schema.is(
      Schema.Struct({
        deploymentType: Schema.Literal('preview'),
        projectId: Schema.Literal(projectId),
        name: Schema.Literal(deployment),
        reference: Schema.Literal(`preview/${stage}`),
        isDefault: Schema.Literal(false),
      }),
    )(body)
  ) {
    throw refuse()
  }

  return false
})

// The provider follows the current default even when it differs from state.
const checkProductionDeployment = Effect.fnUntraced(function* checkProductionDeployment(
  readConvex: ReadApi,
  project: NonNullable<ReturnType<typeof projectIdentity>>,
  recovering: boolean,
) {
  const { status, body } = yield* readConvex(
    `projects/${project.projectId}/list_deployments?deploymentType=prod&isDefault=true`,
  )

  const expected = Schema.Tuple([
    Schema.Struct({
      projectId: Schema.Literal(project.projectId),
      deploymentType: Schema.Literal('prod'),
      isDefault: Schema.Literal(true),
      name: Schema.Literal(project.prodDeploymentName),
      reference: Schema.Literal('production'),
      lastDeployTime: Schema.optionalKey(recovering ? Schema.Null : Schema.NullOr(Schema.Finite)),
    }),
  ])

  if (status !== 200 || !Schema.is(expected)(body)) {
    throw new Error(
      recovering
        ? 'Cannot confirm an unused Convex production deployment. Check the recorded default and its deployment history before retrying Backend creation.'
        : 'Cannot verify the Convex production default. Compare the current default with the deployment recorded in Alchemy project state.',
    )
  }
})

// A preview found only by name is Unowned. The native destroy path would drop its checkpoint.
const checkUnrecordedPreview = Effect.fnUntraced(function* checkUnrecordedPreview(
  readConvex: ReadApi,
  projectId: number,
  stage: string,
) {
  const { status, body } = yield* readConvex(
    `projects/${projectId}/list_deployments?deploymentType=preview`,
  )

  const expected = Schema.Array(
    Schema.Struct({
      projectId: Schema.Literal(projectId),
      deploymentType: Schema.Literal('preview'),
      isDefault: Schema.Literal(false),
      previewIdentifier: Schema.NonEmptyString.check(Schema.makeFilter((value) => value !== stage)),
      reference: Schema.NonEmptyString.check(
        Schema.makeFilter((value) => value !== `preview/${stage}`),
      ),
    }),
  )

  if (status !== 200 || !Schema.is(expected)(body)) {
    throw new Error(
      'Cannot rule out an existing Convex preview. Check this stage’s preview reference in the recorded project. Do not adopt by name.',
    )
  }
})

const deploymentProject = (project: ReturnType<typeof projectIdentity>, production: boolean) => {
  if (project === undefined) {
    return absent
  }

  const projectId = Schema.Literal(project.projectId)

  return production
    ? Schema.Struct({
        projectId,
        teamId: Schema.Literal(project.teamId),
        name: Schema.Literal(project.name),
        prodDeploymentName: Schema.Literal(project.prodDeploymentName),
      })
    : Schema.Struct({ projectId, teamId: absent, name: absent, prodDeploymentName: absent })
}

const checkBackend = Effect.fnUntraced(function* checkBackend(
  row: ResourceState,
  project: ReturnType<typeof projectIdentity>,
  info: Stage,
) {
  const { target, readConvex } = info
  const { stage } = target
  const close = info.verifyClosure !== undefined
  const projectId = project === undefined ? Schema.Never : Schema.Literal(project.projectId)
  const type = Schema.Literal(target.production ? 'prod' : 'preview')
  const waiting = row.propsIncomplete === true
  const waitingForProduction = waiting && target.production

  const props = {
    type,
    project: Schema.Struct({ projectId }),
    name: target.production ? absent : Schema.Literal(stage),
  }

  const origin = Schema.Literal(`https://${info.hostname}`)

  const backend = owned(
    row,
    'Backend',
    'Convex.Deployment',
    interruptedCreate(row)
      ? Schema.Struct({
          ...props,
          project: waitingForProduction ? absent : deploymentProject(project, target.production),
          source: Schema.Literal('./convex'),
          rootDir: Schema.Literal('.'),
          env: Schema.Struct({
            CLOUDFLARE_ACCOUNT_ID: Schema.Literal(target.accountId),
            SITE_URL: origin,
            TRUSTED_ORIGINS: origin,
            BETTER_AUTH_SECRET: waiting ? absent : Schema.Redacted(Schema.NonEmptyString),
            EMAIL_FROM: waitingForProduction
              ? absent
              : Schema.Literal(target.production ? `auth@${target.mailDomain}` : ''),
          }),
        })
      : Schema.Struct(props),
    Schema.Struct({
      type,
      projectId,
      name:
        target.production && project !== undefined
          ? Schema.Literal(project.prodDeploymentName)
          : name,
      reference: Schema.Literal(target.production ? 'production' : `preview/${stage}`),
      previewName: target.production ? absent : Schema.Literal(stage),
    }),
    close,
  )

  if (waitingForProduction) {
    return
  }

  if (project === undefined) {
    throw refuse()
  }

  if (target.production) {
    yield* checkProductionDeployment(readConvex, project, backend === undefined)
  } else if (backend === undefined) {
    yield* checkUnrecordedPreview(readConvex, project.projectId, stage)
  } else {
    if (backend.name === project.prodDeploymentName) {
      throw refuse()
    }

    yield* previewAbsent(readConvex, stage, project.projectId, backend.name)
  }
})

const checkWorker = Effect.fnUntraced(function* checkWorker(row: ResourceState, info: Stage) {
  const { target, hostname, zoneId, workerId, readAccount } = info

  const waiting = row.propsIncomplete === true

  const worker = {
    name: Schema.Literal(target.worker),
    namespace: absent,
    version: absent,
    preview: absent,
  }

  const website = owned(
    row,
    'Website',
    'Cloudflare.Worker',
    interruptedCreate(row)
      ? Schema.Struct({
          ...worker,
          domain:
            zoneId === undefined
              ? Schema.Null
              : Schema.Struct({ name: Schema.Literal(hostname), zoneId: Schema.Literal(zoneId) }),
          routes: absent,
          domains: absent,
          workersDev: Schema.Struct({
            enabled: waiting && !target.production ? absent : Schema.Literal(!target.production),
            previewsEnabled: Schema.Literal(false),
          }),
          rootDir: Schema.Literal('./apps/web'),
          env: Schema.Struct({
            VITE_SITE_URL: Schema.Literal(`https://${hostname}`),
            VITE_CONVEX_URL: waiting ? absent : Schema.NonEmptyString,
            VITE_CONVEX_SITE_URL: waiting ? absent : Schema.NonEmptyString,
          }),
        })
      : Schema.Struct(worker),
    Schema.Struct({
      accountId: Schema.Literal(target.accountId),
      workerName: Schema.Literal(target.worker),
      workerId: workerId === undefined ? Schema.NonEmptyString : Schema.Literal(workerId),
      namespace: absent,
      previewOf: absent,
      versionOf: absent,
      routes: empty,
      affinityZoneIds: empty,
      domain: target.production ? Schema.optionalKey(Schema.Unknown) : absent,
      domains: absent,
    }),
    info.verifyClosure !== undefined,
  )

  if (website === undefined && workerId === undefined) {
    const response = yield* readAccount(`workers/scripts/${target.worker}/settings`)

    if (!workerAbsent(response)) {
      throw refuse()
    }
  } else if (waiting) {
    throw refuse()
  }
})

// A domain filter can miss a secondary destination on another application.
const checkUnrecordedAccess = Effect.fnUntraced(function* checkUnrecordedAccess(
  readAccount: ReadApi,
  hostname: string,
) {
  const perPage = 1000

  const unrelated = Schema.optionalKey(
    Schema.NullOr(Schema.NonEmptyString.check(Schema.makeFilter((value) => value !== hostname))),
  )

  const field = Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString))

  const destination = Schema.Struct({ type: field, uri: unrelated }).check(
    Schema.makeFilter((item) => Boolean(item.type ?? item.uri)),
  )

  const application = Schema.Struct({
    id: field,
    type: field,
    domain: unrelated,
    destinations: Schema.optionalKey(Schema.NullOr(Schema.Array(destination))),
  }).check(Schema.makeFilter((item) => Boolean(item.id ?? item.type ?? item.domain)))

  const decode = Schema.decodeUnknownOption(
    Schema.Struct({
      success: Schema.Literal(true),
      errors: empty,
      result_info: Schema.Struct({
        page: Schema.Int,
        per_page: Schema.Literal(perPage),
        count: Schema.Int,
        total_pages: Schema.Int,
        total_count: Schema.Int,
      }),
      result: Schema.Array(application),
    }),
  )

  let total: number | undefined

  for (let page = 1; ; page += 1) {
    const { status, body } = yield* readAccount(`access/apps?page=${page}&per_page=${perPage}`)
    const apps = decode(body)

    if (status !== 200 || Option.isNone(apps)) {
      throw new Error(
        status === 200
          ? 'Cannot rule out an existing Cloudflare Access application. Check all application domains and destinations for the preview hostname. Do not adopt by name.'
          : 'Could not read the Cloudflare Access application list. Verify that CI can read every page before retrying.',
      )
    }

    const { result, result_info: info } = apps.value
    total ??= info.total_count

    if (
      info.page !== page ||
      info.total_count !== total ||
      (total === 0
        ? info.total_pages !== 0 && info.total_pages !== 1
        : info.total_pages !== Math.ceil(total / perPage)) ||
      info.count !== result.length ||
      result.length !== Math.min(perPage, total - (page - 1) * perPage)
    ) {
      throw new Error(
        'Cloudflare Access returned incomplete or inconsistent pages. Retry when the full application list is available.',
      )
    }

    if (page >= info.total_pages) {
      return
    }
  }
})

const checkAccess = Effect.fnUntraced(function* checkAccess(row: ResourceState, info: Stage) {
  const { target, hostname, readAccount } = info
  const app = { domain: Schema.Literal(hostname), type: Schema.Literal('self_hosted') }

  const access = owned(
    row,
    'PreviewAccess',
    'Cloudflare.Access.Application',
    Schema.Struct({ ...app, applicationId: absent, destinations: absent }),
    Schema.Struct({
      ...app,
      accountId: Schema.Literal(target.accountId),
      applicationId: Schema.String.check(Schema.isUUID()),
      aud: Schema.NonEmptyString,
    }),
    info.verifyClosure !== undefined,
  )

  if (access === undefined) {
    yield* checkUnrecordedAccess(readAccount, hostname)
  } else if (
    (yield* accessAbsent(readAccount, hostname, access.applicationId, access.aud)) &&
    info.verifyClosure === undefined
  ) {
    throw refuse()
  }
})

const checkRow = Effect.fnUntraced(function* checkRow(
  info: Stage,
  project: ReturnType<typeof projectIdentity>,
  fqn: string,
  row: PersistedState | undefined,
) {
  const { target, teamId, zoneId } = info
  const close = info.verifyClosure !== undefined

  if (row === undefined || row.kind === 'action') {
    throw refuse()
  }

  const interrupted = interruptedCreate(row)

  const policy = target.production ? 'protect' : 'destroy'

  if ((interrupted || !target.production) && row.removalPolicy !== policy) {
    throw refuse()
  }

  if (fqn === 'Project' && target.production) {
    projectIdentity(row, target, teamId)

    return
  }

  if (fqn === 'Mail' && target.production && zoneId !== undefined) {
    const mail = { name: Schema.Literal(target.mailDomain), zoneId: Schema.Literal(zoneId) }
    owned(
      row,
      fqn,
      'Cloudflare.Email.SendingSubdomain',
      interrupted
        ? Schema.Struct({ ...mail, previewEnabled: Schema.Literal(false) })
        : Schema.Struct(mail),
      Schema.Struct({ ...mail, subdomainId: Schema.NonEmptyString }),
      close,
    )
  } else if (fqn === 'AuthSecret') {
    owned(
      row,
      fqn,
      'Alchemy.Random',
      Schema.optionalKey(Schema.Struct({})),
      Schema.Struct({ text: Schema.Redacted(Schema.NonEmptyString) }),
      close,
    )
  } else if (fqn === 'Website') {
    yield* checkWorker(row, info)
  } else if (fqn === 'PreviewAccess' && !target.production) {
    yield* checkAccess(row, info)
  } else if (fqn === 'Backend') {
    yield* checkBackend(row, project, info)
  } else {
    throw refuse()
  }
})

// Destroy bypasses the stack program. Validate persisted rows as native Plan reads them.
const checkStage = Effect.fnUntraced(function* checkStage(info: Stage) {
  const { target, teamId, verifyClosure, workerId } = info
  const { name: stack, stage } = yield* Stack

  if (stage !== target.stage || (verifyClosure !== undefined && target.production)) {
    throw refuse()
  }

  const state = yield* yield* State
  const pending = yield* state.getReplacedResources({ stack, stage })

  if (pending.length > 0) {
    throw new Error(
      'This stage has a pending replacement. Reconcile the old and new resource IDs with Alchemy state before retrying.',
    )
  }

  const readProject = state
    .get({ stack, stage: 'prod', fqn: 'Project' })
    .pipe(
      Effect.map((row) => (row === undefined ? undefined : projectIdentity(row, target, teamId))),
    )

  const project = yield* readProject

  if (!target.production && verifyClosure === undefined && project === undefined) {
    throw new Error(
      'Preview requires a recorded Convex project. Check the production deployment on main before retrying the preview.',
    )
  }

  // beta.87 snapshots every listed row, including orphaned resources and actions.
  // Later lists and reads must stay live for Apply's deletion and empty-stage checks.
  let unchecked: Set<string> | undefined
  const recovering = new Set<string>()

  const list: StateService['list'] = Effect.fnUntraced(function* list(request) {
    const ids = yield* state.list(request)

    if (request.stack === stack && request.stage === stage && unchecked === undefined) {
      unchecked = new Set(ids)

      if (workerId !== undefined && !unchecked.has('Website')) {
        throw new Error(
          'A Cloudflare Worker exists without a Website entry in this stage. Verify its ID and ownership tags against Alchemy state. Do not adopt by name.',
        )
      }
    }

    return ids
  })

  const get: StateService['get'] = Effect.fnUntraced(function* get(request) {
    const row = yield* state.get(request)
    const { fqn } = request

    if (request.stack !== stack || request.stage !== stage) {
      return row
    }

    if (unchecked === undefined) {
      throw refuse()
    }

    if (unchecked.has(fqn)) {
      yield* checkRow(info, project, fqn, row)
      unchecked.delete(fqn)

      if (row !== undefined && row.kind !== 'action' && row.attr === undefined) {
        recovering.add(fqn)
      }
    }

    // Protect preview rows during planning. Apply persists the declared destroy
    // policy, including on no-ops, so only a trusted close can remove them.
    return !target.production && verifyClosure === undefined && row !== undefined
      ? { ...row, removalPolicy: 'protect' as const }
      : row
  })

  // Fail closed if Plan ever skips a row. Recheck closure once at the first
  // native delete checkpoint, or before dropping an empty stage's output.
  const ready = yield* Effect.cached(
    Effect.suspend(() =>
      unchecked?.size === 0 ? (verifyClosure ?? Effect.void) : Effect.die(refuse()),
    ),
  )

  // Apply can turn Unowned or a failed recovery read into an empty deleting
  // checkpoint. Require the same physical identity or confirm absence again.
  const set: StateService['set'] = (request) =>
    Effect.gen(function* checkpoint() {
      const { value, fqn } = request

      if (recovering.has(fqn) && value.kind !== 'action') {
        if (
          verifyClosure !== undefined &&
          (value.attr !== undefined) !== (fqn === 'Website' && workerId !== undefined)
        ) {
          throw refuse()
        }

        if (verifyClosure !== undefined || value.attr !== undefined) {
          const current = fqn === 'Backend' && project === undefined ? yield* readProject : project
          yield* checkRow(info, current, fqn, value)
        }
      }

      return yield* state.set(request)
    })

  return {
    ...state,
    list,
    get,
    set: (request) => ready.pipe(Effect.andThen(set(request))),
    setOutput: (request) => ready.pipe(Effect.andThen(state.setOutput(request))),
    delete: (request) => ready.pipe(Effect.andThen(state.delete(request))),
    deleteStack: (request) => ready.pipe(Effect.andThen(state.deleteStack(request))),
  } satisfies StateService
}, Effect.orDie)

export const checkedState = (info: Stage) =>
  Layer.effect(State, checkStage(info).pipe(Effect.map(Effect.succeed))).pipe(
    Layer.provide(
      Cloudflare.state({ accountId: info.target.accountId, workerName: 'affect-org-state' }).pipe(
        // The native CLI couples --yes to bootstrap and upgrade. In CI only main may do either.
        Layer.provide(
          Layer.effect(
            AlchemyContext,
            AlchemyContext.pipe(
              Effect.map((context) => ({
                ...context,
                updateStateStore: info.target.production && context.updateStateStore === true,
              })),
            ),
          ),
        ),
      ),
    ),
  )
