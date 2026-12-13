import * as Cloudflare from '@alchemy.run/cloudflare'
import { AlchemyContext, Stack } from 'alchemy'
import { State } from 'alchemy/State'
import type { Attr, PersistedState, ResourceState } from 'alchemy/State'
import { Array, Effect, Equal, Layer, Option, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import type { actionsTarget } from './alchemy-target'

export const readApi = ({ origin, token }: { origin: string; token: string }) =>
  Effect.fnUntraced(
    function* read(path: string) {
      const client = yield* HttpClient.HttpClient

      const response = yield* client.execute(
        HttpClientRequest.get(`${origin}/${path}`).pipe(HttpClientRequest.bearerToken(token)),
      )

      const { status } = response

      if (status === 401 || status === 403) {
        throw new Error(
          `Deployment verification was denied (HTTP ${status}). Check the account and token permissions.`,
        )
      }

      if (status === 429 || status >= 500) {
        throw new Error(
          `Deployment verification hit a temporary provider failure (HTTP ${status}). Rerun the same job after the provider recovers.`,
        )
      }

      return { status, body: yield* response.json }
    },
    Effect.timeout('10 seconds'),
    Effect.provide(FetchHttpClient.layer),
    Effect.catch(() => Effect.die(new Error('Could not verify deployment identity.'))),
  )

export type ReadApi = ReturnType<typeof readApi>

type Fields = Record<string, Schema.ConstraintDecoder<unknown>>

const cloudflareMissing = (error: Fields) =>
  Schema.is(
    Schema.Struct({
      status: Schema.Literal(404),
      body: Schema.Struct({
        success: Schema.Literal(false),
        errors: Schema.Tuple([Schema.Struct(error)]),
      }),
    }),
  )

export const workerAbsent = cloudflareMissing({ code: Schema.Literal(10_007) })

export const accessAbsent = cloudflareMissing({
  message: Schema.String.check(Schema.isPattern(/unknown_application/u)),
})

type Stage = {
  target: ReturnType<typeof actionsTarget>
  teamId: number
  hostname: string
  zoneId: string | undefined
  workerId: string | undefined
  verifyClosure: Effect.Effect<void> | undefined
  readConvex: ReadApi
  readCloudflare: ReadApi
  readAccount: ReadApi
}

const refuse = () =>
  new Error(
    'Incomplete or unowned Alchemy state. Verify this stage’s resource IDs against Cloudflare and Convex and repair the state manually before retrying. Do not adopt by name.',
  )

const name = Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u))
const absent = Schema.optional(Schema.Never)
const empty = Schema.optional(Schema.Array(Schema.Never))

const identity = <F extends Fields>(value: Attr, fields: F) =>
  Option.getOrThrowWith(Schema.decodeUnknownOption(Schema.Struct(fields))(value), refuse)

const resumable = Schema.Literals(['created', 'updated', 'updating'])

const previousOutput = Schema.Struct({
  props: Schema.Record(Schema.String, Schema.Unknown),
  attr: Schema.Record(Schema.String, Schema.Unknown),
  bindings: Schema.Array(Schema.Unknown),
})

// A normal native update keeps the recorded attributes until reconcile succeeds.
const checkUpdate = (row: ResourceState) => {
  if (
    row.status === 'updating' &&
    (row.adopting !== undefined ||
      !Schema.is(previousOutput)(row.old) ||
      !Equal.equals(row.attr, row.old.attr))
  ) {
    throw refuse()
  }
}

const checkProps = (row: ResourceState, props: Schema.ConstraintDecoder<unknown>) => {
  if (
    !Schema.is(props)(row.props) ||
    (row.status === 'updating' && !Schema.is(props)(row.old.props))
  ) {
    throw refuse()
  }
}

const projectIdentity = (row: PersistedState, { target, teamId }: Stage) => {
  if (row.kind === 'action') {
    throw refuse()
  }

  checkUpdate(row)

  return identity(row, {
    fqn: Schema.Literal('Project'),
    resourceType: Schema.Literal('Convex.Project'),
    status: resumable,
    attr: Schema.Struct({
      name: Schema.Literal(target.project),
      teamId: Schema.Literal(teamId),
      projectId: Schema.Int.check(Schema.isGreaterThan(0)),
      prodDeploymentName: name,
    }),
  }).attr
}

type Project = ReturnType<typeof projectIdentity>

// The provider follows a changed production default and deletes previews by name.
const checkBackend = Effect.fnUntraced(function* checkBackend(
  attr: Attr,
  project: Project,
  { target, readConvex }: Stage,
) {
  const { production, stage } = target
  const projectId = Schema.Literal(project.projectId)
  const type = Schema.Literal(production ? 'prod' : 'preview')
  const reference = Schema.Literal(production ? 'production' : `preview/${stage}`)

  const deployment = identity(attr, {
    projectId,
    reference,
    type,
    name: production ? Schema.Literal(project.prodDeploymentName) : name,
    previewName: production ? absent : Schema.Literal(stage),
  })

  if (!production && deployment.name === project.prodDeploymentName) {
    throw refuse()
  }

  const live = yield* readConvex(
    production
      ? `projects/${project.projectId}/list_deployments?deploymentType=prod&isDefault=true`
      : `deployments/${deployment.name}`,
  )

  // An expired preview is recreated on deploy and is already gone on destroy.
  if (!production && live.status === 404) {
    return
  }

  const expected = Schema.Struct({
    projectId,
    reference,
    name: Schema.Literal(deployment.name),
    deploymentType: type,
    isDefault: Schema.Literal(production),
  })

  if (
    live.status !== 200 ||
    !Schema.is(production ? Schema.Tuple([expected]) : expected)(live.body)
  ) {
    throw production
      ? new Error(
          'Compare the current default with the deployment recorded in Alchemy project state before retrying.',
        )
      : refuse()
  }
})

const checkAccess = Effect.fnUntraced(function* checkAccess(row: ResourceState, info: Stage) {
  const domain = Schema.Literal(info.hostname)
  const app = { type: Schema.Literal('self_hosted'), domain }

  checkProps(row, Schema.Struct({ ...app, applicationId: absent }))

  const { attr: access } = identity(row, {
    resourceType: Schema.Literal('Cloudflare.Access.Application'),
    attr: Schema.Struct({
      ...app,
      accountId: Schema.Literal(info.target.accountId),
      applicationId: Schema.String.check(Schema.isUUID()),
      aud: Schema.NonEmptyString,
    }),
  })

  const live = yield* info.readAccount(`access/apps/${access.applicationId}`)

  if (info.verifyClosure !== undefined && accessAbsent(live)) {
    return
  }

  identity(live, {
    status: Schema.Literal(200),
    body: Schema.Struct({
      success: Schema.Literal(true),
      result: Schema.Struct({
        ...app,
        id: Schema.Literal(access.applicationId),
        aud: Schema.Literal(access.aud),
        destinations: Schema.optionalKey(
          Schema.NullOr(
            Schema.Array(Schema.Struct({ type: Schema.Literal('public'), uri: domain })),
          ),
        ),
      }),
    }),
  })
})

const checkWorker = (row: ResourceState, { target, workerId }: Stage) => {
  const workerName = Schema.Literal(target.worker)

  // Account, script and mode determine whether the provider replaces a Worker.
  checkProps(
    row,
    Schema.Struct({
      name: workerName,
      namespace: absent,
      preview: absent,
      version: absent,
    }),
  )

  if (row.status === 'creating') {
    // A failed first Vite build can leave state before any Worker is uploaded.
    // The ingress preflight has already checked the expected hostname and script.
    if (workerId !== undefined) {
      throw refuse()
    }

    identity(row, {
      attr: absent,
      adopting: absent,
      adoptionBlocked: absent,
      propsIncomplete: absent,
    })

    return
  }

  identity(row, {
    attr: Schema.Struct({
      accountId: Schema.Literal(target.accountId),
      workerName,
      workerId: workerId === undefined ? Schema.NonEmptyString : Schema.Literal(workerId),
      namespace: absent,
      previewOf: absent,
      versionOf: absent,
      routes: empty,
      affinityZoneIds: empty,
      domain: target.production ? Schema.optionalKey(Schema.Unknown) : absent,
      domains: absent,
    }),
  })
}

const checkResource = Effect.fnUntraced(function* checkResource(
  row: ResourceState,
  project: Project | undefined,
  info: Stage,
) {
  const { target, zoneId } = info
  const { fqn, resourceType, attr } = row

  if (fqn === 'Website' && resourceType === 'Cloudflare.Worker') {
    checkWorker(row, info)

    return
  }

  if (attr === undefined || row.status === 'creating') {
    throw refuse()
  }

  if (fqn === 'Project' && target.production) {
    projectIdentity(row, info)
  } else if (
    fqn === 'Mail' &&
    target.production &&
    resourceType === 'Cloudflare.Email.SendingSubdomain' &&
    zoneId !== undefined
  ) {
    const mail = {
      name: Schema.Literal(target.mailDomain),
      zoneId: Schema.Literal(zoneId),
    }

    checkProps(row, Schema.Struct(mail))

    const { subdomainId } = identity(attr, { ...mail, subdomainId: Schema.NonEmptyString })

    // The pinned provider can fall back to the name after a recorded ID disappears.
    const live = yield* info.readCloudflare(
      `zones/${zoneId}/email/sending/subdomains/${encodeURIComponent(subdomainId)}`,
    )

    identity(live, {
      status: Schema.Literal(200),
      body: Schema.Struct({
        success: Schema.Literal(true),
        result: Schema.Struct({ name: mail.name, tag: Schema.Literal(subdomainId) }),
      }),
    })
  } else if (fqn === 'AuthSecret' && resourceType === 'Alchemy.Random') {
    identity(attr, { text: Schema.Redacted(Schema.NonEmptyString) })
  } else if (fqn === 'PreviewAccess' && !target.production) {
    yield* checkAccess(row, info)
  } else if (fqn === 'Backend' && project !== undefined && resourceType === 'Convex.Deployment') {
    yield* checkBackend(attr, project, info)
  } else {
    throw refuse()
  }
})

// Destroy skips the stack program and treats every stored resource as an orphan.
// Only inspect the configured identities. Leave planning and all state writes to Alchemy.
const checkStage = Effect.fnUntraced(function* checkStage(info: Stage) {
  const { target, verifyClosure, workerId } = info
  const { name: stack, stage } = yield* Stack
  const close = verifyClosure !== undefined

  if (stage !== target.stage || (close && target.production)) {
    throw refuse()
  }

  const state = yield* yield* State
  const ids = yield* state.list({ stack, stage })

  if ((yield* state.getReplacedResources({ stack, stage })).length > 0) {
    throw new Error(
      'This stage has a pending replacement. Reconcile the old and new resource IDs with Alchemy state before retrying.',
    )
  }

  if (workerId !== undefined && !Array.contains(ids, 'Website')) {
    throw new Error(
      'Worker exists without a Website entry. Verify its ID and ownership tags against Alchemy state. Do not adopt by name.',
    )
  }

  const recorded = yield* state.get({ stack, stage: 'prod', fqn: 'Project' })
  const project = recorded === undefined ? undefined : projectIdentity(recorded, info)

  if (!target.production && !close && project === undefined) {
    throw new Error(
      'Preview requires a recorded Convex project. Check the production deployment on main before retrying the preview.',
    )
  }

  if (!close && ids.length > 0 && Array.difference(['Backend', 'AuthSecret'], ids).length > 0) {
    throw refuse()
  }

  for (const fqn of ids) {
    const row = yield* state.get({ stack, stage, fqn })

    if (row === undefined || row.kind === 'action') {
      throw refuse()
    }

    identity(row, {
      fqn: Schema.Literal(fqn),
      logicalId: Schema.Literal(fqn),
      providerMode: Schema.optional(Schema.Literal('live')),
      removalPolicy: target.production ? Schema.optional(Schema.String) : Schema.Literal('destroy'),
      status: close
        ? Schema.Literals(['created', 'updated', 'updating', 'creating', 'deleting'])
        : Schema.Union([resumable, Schema.Literal('creating')]),
    })

    checkUpdate(row)
    yield* checkResource(row, project, info)
  }

  if (verifyClosure !== undefined) {
    yield* verifyClosure
  }
}, Effect.orDie)

export const checkedState = (info: Stage) =>
  Layer.effectDiscard(checkStage(info)).pipe(
    Layer.provideMerge(
      Cloudflare.state({ accountId: info.target.accountId, workerName: 'affect-org-state' }).pipe(
        // --yes also approves shared-store bootstrap and upgrades. Only main may do either.
        Layer.updateService(AlchemyContext, (context) => ({
          ...context,
          updateStateStore: info.target.production && context.updateStateStore === true,
        })),
      ),
    ),
  )
