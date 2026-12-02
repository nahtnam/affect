import * as Alchemist from 'alchemy/Alchemist'
import { State } from 'alchemy/State'
import { runMain } from 'alchemy/Util/PlatformServices'
import { Cause, Effect, Layer, Logger } from 'effect'
import { env, stderr, stdout } from 'node:process'

const applyPreview = Effect.gen(function* applyPreview() {
  const stage = env['ALCHEMY_STAGE']

  if (env['CI'] !== 'true' || stage === undefined || !/^pr-[1-9][0-9]{0,8}$/u.test(stage)) {
    return yield* Effect.die(new Error('The CI engine only accepts a preview stage.'))
  }

  const stack = yield* Alchemist.importStack('./alchemy.run.ts')

  const plan = yield* Alchemist.plan({
    stack,
    stage,
    envFile: '/dev/null',
    operation: 'deploy',
    updateStateStore: false,
  })

  const { create, update, noop, adopted, replace, delete: removed, orphaned, run } = plan.summary

  const pendingReplacements = yield* State.pipe(
    Effect.flatten,
    Effect.flatMap((state) => state.getReplacedResources({ stack: plan.stack.name, stage })),
    Effect.provideContext(plan.context),
  )

  if (adopted + replace + removed + orphaned + run !== 0 || pendingReplacements.length > 0) {
    return yield* Effect.die(
      new Error('The preview plan requires an unsupported resource transition.'),
    )
  }

  stdout.write(`Preview plan: ${create} create, ${update} update, ${noop} unchanged.\n`)

  return yield* Effect.asVoid(
    Effect.when(Alchemist.apply(plan), Effect.succeed(Alchemist.hasChanges(plan))),
  )
})

runMain(
  applyPreview.pipe(
    Effect.provide(Layer.merge(Alchemist.layer(), Logger.layer([]))),
    Effect.scoped,
    Effect.tapCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.sync(() => {
            stderr.write(
              'Trusted preview apply failed. Check the existing state store and provider target before retrying.\n',
            )
          }),
    ),
  ),
  { disableErrorReporting: true },
)
