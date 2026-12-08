import type { DeploymentInput } from '@samebase/alchemy-convex'
import type { Output } from 'alchemy/Output'
import type { EnvFromDefinition } from 'convex/server'
import { Array, Record, Redacted, Schema, String } from 'effect'
import type envDefinition from '../convex/envDefinition'
import type { publicEnv as publicEnvKeys } from '../convex/envDefinition'

const singleLine = Schema.String.check(
  Schema.makeFilter((value) => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)),
)

const trimmedLine = singleLine.pipe(Schema.decodeTo(Schema.Trim))
const token = trimmedLine.check(Schema.isNonEmpty())
const emailToken = Schema.RedactedFromValue(token)

const httpsOrigin = singleLine
  .check(Schema.isPattern(/^https:\/\/[^/?#\\@\s]+\/?$/iu))
  .pipe(Schema.decodeTo(Schema.URLFromString))

const inputs = {
  senderName: {
    name: 'AFFECT_EMAIL_FROM_NAME',
    schema: trimmedLine,
    requirement: 'be a sender name without control characters or line separators',
  },
  posthogHost: {
    name: 'AFFECT_POSTHOG_HOST',
    schema: httpsOrigin,
    requirement: 'be an HTTPS origin without credentials, a path, a query, or a fragment',
  },
  posthogKey: {
    name: 'AFFECT_POSTHOG_KEY',
    schema: token,
    requirement: 'be a nonblank PostHog project key without control characters',
  },
  productionToken: {
    name: 'AFFECT_EMAIL_TOKEN',
    schema: emailToken,
    requirement: 'be a nonblank Email Sending token without control characters',
  },
} as const

const bindingName = Schema.String.check(
  Schema.isMaxLength(256),
  Schema.isPattern(/^APP_[A-Z0-9_]+$/u),
)

const bindingConsumer = Schema.Literals(['convex', 'worker'])
const bindingStage = Schema.Literals(['production', 'preview'])

const bindingDeclarations = Schema.fromJsonString(
  Schema.Record(
    bindingName,
    Schema.Struct({
      consumers: Schema.Array(bindingConsumer).check(Schema.isNonEmpty(), Schema.isUnique()),
      stages: Schema.Array(bindingStage).check(Schema.isNonEmpty(), Schema.isUnique()),
    }),
  ),
)

const bindingValues = Schema.fromJsonString(Schema.Record(bindingName, Schema.String))
const bindingLimits = { convex: 8 * 1024, worker: 5000 }

const readBindingsJson = <T>(
  schema: Schema.Codec<T, string>,
  raw: string | undefined,
  limit: number,
  label: string,
) => {
  if (raw !== undefined && Buffer.byteLength(raw) > limit) {
    throw new Error(`${label} exceeds its size limit.`)
  }

  const decoded = Schema.decodeOption(schema)(raw ?? '{}', { onExcessProperty: 'error' })

  if (decoded._tag === 'None') {
    throw new Error(`${label} has an invalid format.`)
  }

  return decoded.value
}

export const alchemyAppBindings = ({
  declarations,
  values,
  production,
}: {
  declarations: string | undefined
  values: string | undefined
  production: boolean
}) => {
  const declared = readBindingsJson(bindingDeclarations, declarations, 4096, '.affect/env.json')
  const configured = readBindingsJson(bindingValues, values, 48 * 1024, 'AFFECT_APP_SECRETS')
  const stage = production ? 'production' : 'preview'

  const bindings: Record<typeof bindingConsumer.Type, Record<string, string>> = {
    convex: {},
    worker: {},
  }

  for (const [name, declaration] of Record.toEntries(declared)) {
    if (!Array.contains(declaration.stages, stage)) {
      continue
    }

    const value = configured[name]

    if (value === undefined || String.trim(value) === '' || String.includes('\0')(value)) {
      throw new Error(`Set ${name} in the ${stage} application secret.`)
    }

    for (const consumer of declaration.consumers) {
      if (Buffer.byteLength(value) > bindingLimits[consumer]) {
        throw new Error(`${name} exceeds the ${consumer} binding size limit.`)
      }

      bindings[consumer][name] = value
    }
  }

  return bindings
}

const readInput = <T>(
  env: NodeJS.ProcessEnv,
  input: {
    name: string
    schema: Schema.ConstraintCodec<T, string, never, unknown>
    requirement: string
  },
) => {
  const raw = env[input.name]
  const value = raw === undefined ? undefined : Schema.decodeOption(input.schema)(raw)

  if (value?._tag !== 'Some') {
    throw new Error(`${input.name} must ${input.requirement}.`)
  }

  return value.value
}

export const alchemyEmailToken = (env: NodeJS.ProcessEnv) => readInput(env, inputs.productionToken)

export const readAlchemyEnv = ({
  env,
  production,
}: {
  env: NodeJS.ProcessEnv
  production: boolean
}) => {
  const { senderName, posthogHost, posthogKey } = inputs
  const hasPosthogHost = env[posthogHost.name] !== undefined
  const hasPosthogKey = env[posthogKey.name] !== undefined

  if (hasPosthogHost !== hasPosthogKey) {
    throw new Error(`Set both ${posthogHost.name} and ${posthogKey.name}, or omit both.`)
  }

  return {
    production,
    senderName: env[senderName.name] === undefined ? undefined : readInput(env, senderName),
    posthog: hasPosthogHost
      ? { host: readInput(env, posthogHost).origin, key: readInput(env, posthogKey) }
      : undefined,
  }
}

type Binding<T> = T | Output<T>

type TextBinding = Binding<string>

type SecretBinding = Binding<Redacted.Redacted>

type BackendDefinition = EnvFromDefinition<typeof envDefinition>

type BackendEnv = {
  [K in keyof BackendDefinition]: K extends
    | 'BETTER_AUTH_SECRET'
    | 'CLOUDFLARE_API_TOKEN'
    | 'POSTHOG_PROJECT_TOKEN'
    ? Binding<Redacted.Redacted<Exclude<BackendDefinition[K], undefined>>>
    : Binding<Exclude<BackendDefinition[K], undefined>>
}

type PublicKeys = (typeof publicEnvKeys)[number] | 'VITE_CONVEX_URL' | 'VITE_CONVEX_SITE_URL'

type AnalyticsPublicKeys = 'VITE_POSTHOG_HOST' | 'VITE_POSTHOG_KEY'

type PublicEnv = Record<Exclude<PublicKeys, AnalyticsPublicKeys>, TextBinding> &
  Partial<Record<Extract<PublicKeys, AnalyticsPublicKeys>, string>>

type CheckedKeys<Bindings, Contract> = Contract &
  Record<Exclude<keyof Bindings, keyof Contract>, never>

export const alchemyBindings = <
  Origin extends TextBinding,
  Account extends TextBinding,
  AuthSecret extends SecretBinding,
  Sender extends TextBinding,
  Token extends SecretBinding,
>({
  settings,
  outputs,
}: {
  settings: ReturnType<typeof readAlchemyEnv>
  outputs: {
    origin: Origin
    accountId: Account
    authSecret: AuthSecret
    email?: { sender: Sender; token: Token } | undefined
  }
}) => {
  const email = settings.production ? outputs.email : { sender: '', token: Redacted.make('') }

  if (email === undefined) {
    throw new Error('Production requires generated email bindings.')
  }

  const { senderName, posthog } = settings

  const requiredBackendEnv = {
    BETTER_AUTH_SECRET: outputs.authSecret,
    CLOUDFLARE_ACCOUNT_ID: outputs.accountId,
    CLOUDFLARE_API_TOKEN: email.token,
    EMAIL_FROM: email.sender,
    SITE_URL: outputs.origin,
    TRUSTED_ORIGINS: outputs.origin,
    POSTHOG_PROJECT_TOKEN: Redacted.make(posthog?.key ?? ''),
  } as const

  const backendEnv: typeof requiredBackendEnv &
    Pick<BackendEnv, 'EMAIL_FROM_NAME' | 'POSTHOG_HOST' | 'PREVIEW_EMAIL_DELIVERY_DISABLED'> =
    requiredBackendEnv satisfies CheckedKeys<typeof requiredBackendEnv, BackendEnv>

  if (senderName !== undefined) {
    backendEnv.EMAIL_FROM_NAME = senderName
  }

  if (posthog !== undefined) {
    backendEnv.POSTHOG_HOST = posthog.host
  }

  if (!settings.production) {
    backendEnv.PREVIEW_EMAIL_DELIVERY_DISABLED = 'true'
  }

  // Convex deployment URLs are available after declaring the backend.
  const publicEnv = <CloudUrl extends TextBinding, SiteUrl extends TextBinding>({
    convexUrl,
    convexSiteUrl,
  }: {
    convexUrl: CloudUrl
    convexSiteUrl: SiteUrl
  }) => {
    const requiredPublicEnv = {
      VITE_SITE_URL: outputs.origin,
      VITE_CONVEX_URL: convexUrl,
      VITE_CONVEX_SITE_URL: convexSiteUrl,
    } as const

    const viteEnv: typeof requiredPublicEnv & Pick<PublicEnv, AnalyticsPublicKeys> =
      requiredPublicEnv satisfies CheckedKeys<typeof requiredPublicEnv, PublicEnv>

    if (posthog !== undefined) {
      viteEnv.VITE_POSTHOG_HOST = posthog.host
      viteEnv.VITE_POSTHOG_KEY = posthog.key
    }

    return viteEnv
  }

  return { backendEnv: backendEnv satisfies NonNullable<DeploymentInput['env']>, publicEnv }
}
