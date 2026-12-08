import * as Alchemist from 'alchemy/Alchemist'
import { State } from 'alchemy/State'
import { runMain } from 'alchemy/Util/PlatformServices'
import { Cause, Effect, Layer, Logger } from 'effect'
import { env, stderr, stdout } from 'node:process'

const applyDeployment = Effect.gen(function* applyDeployment() {
  const stage = env['ALCHEMY_STAGE']
  const event = env['GITHUB_EVENT_NAME']
  const ref = env['GITHUB_REF']

  const pullNumber = /^refs\/pull\/(?<number>[1-9][0-9]{0,8})\/merge$/u.exec(ref ?? '')?.groups?.[
    'number'
  ]

  if (
    env['GITHUB_ACTIONS'] !== 'true' ||
    !(
      (event === 'push' && ref === 'refs/heads/main' && stage === 'prod') ||
      (event === 'pull_request' && pullNumber !== undefined && stage === `pr-${pullNumber}`)
    )
  ) {
    return yield* Effect.die(new Error('The CI engine requires an authorized deployment stage.'))
  }

  const stack = yield* Alchemist.importStack('./alchemy.run.ts')

  const plan = yield* Alchemist.plan({
    stack,
    stage,
    envFile: '/dev/null',
    operation: 'deploy',
    updateStateStore: true,
  })

  const { create, update, noop, adopted, replace, delete: removed, orphaned, run } = plan.summary

  const pendingReplacements = yield* State.pipe(
    Effect.flatten,
    Effect.flatMap((state) => state.getReplacedResources({ stack: plan.stack.name, stage })),
    Effect.provideContext(plan.context),
  )

  if (adopted + replace + removed + orphaned + run !== 0 || pendingReplacements.length > 0) {
    return yield* Effect.die(
      new Error('The deployment plan requires an unsupported resource transition.'),
    )
  }

  stdout.write(`Deployment plan: ${create} create, ${update} update, ${noop} unchanged.\n`)

  return yield* Effect.asVoid(
    Effect.when(Alchemist.apply(plan), Effect.succeed(Alchemist.hasChanges(plan))),
  )
})

runMain(
  applyDeployment.pipe(
    Effect.provide(Layer.merge(Alchemist.layer(), Logger.layer([]))),
    Effect.scoped,
    Effect.tapCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.sync(() => {
            stderr.write(
              'Trusted apply failed. Check the state store and provider target before retrying.\n',
            )
          }),
    ),
  ),
  { disableErrorReporting: true },
)
