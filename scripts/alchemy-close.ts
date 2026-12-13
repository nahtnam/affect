import * as Cloudflare from '@alchemy.run/cloudflare'
import * as Provider from 'alchemy/Provider'
import { Effect, Layer } from 'effect'
import { accessAbsent, workerAbsent } from './alchemy-ci-apply'
import type { ReadApi } from './alchemy-ci-apply'

export const previewProviders = ({
  readAccount,
  worker,
  close,
}: {
  readAccount: ReadApi
  worker: string
  close: boolean
}) => {
  const requireWorkerAbsent = Effect.gen(function* requireWorkerAbsent() {
    const response = yield* readAccount(`workers/scripts/${worker}/settings`)

    if (!workerAbsent(response)) {
      throw new Error('Worker absence was not confirmed. Keeping preview Access in place.')
    }
  })

  const access = Provider.effect(
    Cloudflare.Access.Application,
    Effect.gen(function* access() {
      const native = yield* Provider.findProvider(Cloudflare.Access.Application)

      return {
        ...native,
        // Reconcile checks the live policy even when the declared props are unchanged.
        diff: Effect.fnUntraced(function* diff(args) {
          const plan = yield* native.diff?.(args) ?? Effect.void

          return plan ?? (args.output === undefined ? undefined : { action: 'update' as const })
        }),
        delete: Effect.fnUntraced(function* removeAccess(args) {
          if (!close) {
            throw new Error('Only a confirmed PR closure can remove preview Access.')
          }

          yield* requireWorkerAbsent
          yield* native.delete(args)

          // The Access provider suppresses all DELETE errors, including permission failures.
          const response = yield* readAccount(`access/apps/${args.output.applicationId}`)

          if (!accessAbsent(response)) {
            throw new Error('Preview Access deletion was not confirmed. Retry close.')
          }
        }),
      }
    }),
  )

  if (!close) {
    return access
  }

  // Keep the native deleting checkpoint if Cloudflare accepted the request but
  // still serves the Worker. Alchemy blocks its dependencies until a later retry.
  return Layer.merge(
    access,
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
  )
}
