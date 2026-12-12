import * as Cloudflare from '@alchemy.run/cloudflare'
import * as Convex from '@samebase/alchemy-convex'
import * as Provider from 'alchemy/Provider'
import { Effect, Layer } from 'effect'
import { accessAbsent, previewAbsent, workerAbsent } from './alchemy-ci-apply'
import type { ReadApi } from './alchemy-ci-apply'

export const previewProviders = ({
  close,
  readAccount,
  readConvex,
  worker,
  hostname,
  stage,
}: {
  close: boolean
  readAccount: ReadApi
  readConvex: ReadApi
  worker: string
  hostname: string
  stage: string
}) => {
  if (!close) {
    return Provider.effect(
      Cloudflare.Access.Application,
      Effect.gen(function* access() {
        const native = yield* Provider.findProvider(Cloudflare.Access.Application)

        return {
          ...native,
          // Unchanged props can hide an externally bypassed app. Native reconcile
          // compares the live policy and only sends a PUT when it differs.
          diff: Effect.fnUntraced(function* diff(args) {
            const plan = yield* native.diff?.(args) ?? Effect.void

            return plan ?? (args.output === undefined ? undefined : { action: 'update' as const })
          }),
        }
      }),
    )
  }

  // Keep Alchemy's dependency ordering and deleting checkpoint. A failed confirmation
  // must fail the provider call, while the exact IDs are still in native state.
  const requireWorkerAbsent = Effect.gen(function* requireWorkerAbsent() {
    const response = yield* readAccount(`workers/scripts/${worker}/settings`)

    if (!workerAbsent(response)) {
      throw new Error('Worker absence was not confirmed. Keeping preview Access in place.')
    }
  })

  return Layer.mergeAll(
    Provider.effect(
      Cloudflare.Workers.Worker,
      Effect.gen(function* website() {
        const native = yield* Provider.findProvider(Cloudflare.Workers.Worker, 'live')

        return {
          ...native,
          delete: (args) => native.delete(args).pipe(Effect.andThen(requireWorkerAbsent)),
        }
      }),
    ),
    Provider.effect(
      Cloudflare.Access.Application,
      Effect.gen(function* access() {
        const native = yield* Provider.findProvider(Cloudflare.Access.Application)

        return {
          ...native,
          delete: Effect.fnUntraced(function* removeAccess(args) {
            const { applicationId, aud } = args.output
            const absent = accessAbsent(readAccount, hostname, applicationId, aud)

            if (yield* absent) {
              return
            }

            yield* requireWorkerAbsent
            yield* native.delete(args)

            // beta.87 catches every Access DELETE error, including denied requests.
            if (!(yield* absent)) {
              throw new Error('Preview Access deletion was not confirmed. Retry close.')
            }
          }),
        }
      }),
    ),
    Provider.effect(
      Convex.Deployment,
      Effect.gen(function* backend() {
        const native = yield* Provider.findProvider(Convex.Deployment)

        return {
          ...native,
          delete: Effect.fnUntraced(function* removePreview(args) {
            const absent = previewAbsent(readConvex, stage, args.output.projectId, args.output.name)

            if (yield* absent) {
              return
            }

            yield* native.delete(args)

            if (!(yield* absent)) {
              throw new Error('Convex preview deletion was not confirmed. Retry close.')
            }
          }),
        }
      }),
    ),
  )
}
