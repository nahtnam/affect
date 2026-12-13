import { Record, Schema } from 'effect'

const key = Schema.String.check(Schema.isMaxLength(256), Schema.isPattern(/^APP_[A-Z0-9_]+$/u))

const declaration = Schema.Struct({
  consumers: Schema.NonEmptyArray(Schema.Literals(['convex', 'worker'])).check(Schema.isUnique()),
  stages: Schema.NonEmptyArray(Schema.Literals(['production', 'preview'])).check(Schema.isUnique()),
  required: Schema.Boolean,
  schema: Schema.declare(Schema.isSchema),
})

export type AppSecret = typeof declaration.Type & { schema: Schema.ConstraintCodec<string, string> }

// The Actions entrypoint executes TypeScript directly, before it can rely on a typecheck.
export const appEnvEntries = (definitions: Record<string, AppSecret>) => {
  const entries = Record.toEntries(definitions)

  for (const [name, definition] of entries) {
    if (name === 'APP_CLOUDFLARE_EMAIL_TOKEN' || name === 'APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN') {
      throw new Error(`${name} is reserved for production email delivery.`)
    }

    if (!Schema.is(key)(name)) {
      throw new Error(
        'Use APP_ followed by uppercase letters, numbers or underscores in app-env.ts.',
      )
    }

    if (
      Schema.decodeOption(declaration)(definition, { onExcessProperty: 'error' })._tag === 'None'
    ) {
      throw new Error(`Check consumers, stages, required and schema for ${name} in app-env.ts.`)
    }
  }

  return entries
}
