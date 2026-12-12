import type { DeploymentInput } from '@samebase/alchemy-convex'
import type { Output } from 'alchemy/Output'
import type { EnvFromDefinition } from 'convex/server'
import { Option, Record, Redacted, Schema, String } from 'effect'
import { contains, filter, makeBy, map } from 'effect/Array'
import { env as processEnv, getBuiltinModule, stderr } from 'node:process'
import { appEnv } from '../app-env'
import type { AppSecret } from './app-env-schema'
import { appEnvEntries } from './app-env-schema'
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

const slots = makeBy(16, (index) => `APP_SECRET_${String.padStart(2, '0')(`${index}`)}`)
const suffix = String.slice('APP_'.length)
const bindingLimits = { convex: 8 * 1024, worker: 5000 }
const secretLine = singleLine.check(Schema.makeFilter((value) => String.trim(value) !== ''))
const encodeKeys = Schema.encodeOption(Schema.fromJsonString(Schema.Array(Schema.String)))

type AppBindings = Record<keyof typeof bindingLimits, Record<string, string>>

const isProduction = (stage: string | undefined) => {
  if (!/^(?:prod|pr-[1-9][0-9]{0,8})$/u.test(stage ?? '')) {
    throw new Error('Set ALCHEMY_STAGE to prod or pr-<number>.')
  }

  return stage === 'prod'
}

const appSlots = (declarations: Record<string, AppSecret>, production: boolean) => {
  const stage = production ? 'production' : 'preview'

  const entries = filter(appEnvEntries(declarations), ([, { stages }]) => contains(stages, stage))

  if (entries.length > slots.length) {
    throw new Error(
      `app-env.ts exceeds the ${slots.length} application secrets allowed for ${stage}.`,
    )
  }

  const keys = map(slots, (_, index) => suffix(entries[index]?.[0] ?? ''))

  return { entries, keys: Option.getOrThrow(encodeKeys(keys)) }
}

if (import.meta.main) {
  const { keys } = appSlots(appEnv, isProduction(processEnv['ALCHEMY_STAGE']))
  const output = processEnv['GITHUB_OUTPUT']

  if (output === undefined || output === '') {
    throw new Error('GitHub Actions must supply GITHUB_OUTPUT.')
  }

  getBuiltinModule('node:fs').appendFileSync(output, `keys=${keys}\n`)
}

// The CI runner hides arbitrary stack errors. Report only our own diagnostics with
// validated names here, never schema causes, supplied mappings or input values.
const bindingError = (env: NodeJS.ProcessEnv, message: string) => {
  if (env === processEnv && env['GITHUB_ACTIONS'] === 'true') {
    stderr.write(`${message}\n`)
  }

  return new Error(message)
}

const takeSlots = (env: NodeJS.ProcessEnv) => {
  const mapping = env['AFFECT_APP_SLOT_KEYS']

  const legacy =
    (env['AFFECT_APP_SECRETS'] ?? '') !== '' || env['AFFECT_HAS_LEGACY_APP_SECRETS'] === 'true'

  const values = map(slots, (name) => env[name])
  let overflow = false

  // Scrub before validation so even failures cannot pass slots to provider subprocesses.
  for (const name of Record.keys<string, string | undefined>(env)) {
    if (String.startsWith('APP_SECRET_')(name)) {
      if (!contains(slots, name) && (env[name] ?? '') !== '') {
        overflow = true
      }

      if (!Reflect.deleteProperty(env, name)) {
        throw bindingError(
          env,
          'Could not clear application secret slots from the process environment.',
        )
      }
    }
  }

  Reflect.deleteProperty(env, 'AFFECT_APP_SLOT_KEYS')
  Reflect.deleteProperty(env, 'AFFECT_APP_SECRETS')

  if (overflow) {
    throw bindingError(
      env,
      'Unexpected application secret slot outside APP_SECRET_00 through APP_SECRET_15.',
    )
  }

  return { mapping, legacy, values }
}

export const appBindingReader =
  (declarations: Record<string, AppSecret>) =>
  ({
    env,
    production,
    legacyDeclarationExists,
  }: {
    env: NodeJS.ProcessEnv
    production: boolean
    legacyDeclarationExists: boolean
  }) => {
    const { mapping, legacy, values } = takeSlots(env)

    if (legacyDeclarationExists || legacy) {
      throw bindingError(
        env,
        'Move .affect/env.json declarations to app-env.ts and replace the legacy JSON secret with individual APP_PRODUCTION_* or APP_PREVIEW_* GitHub Actions secrets.',
      )
    }

    if (env['ALCHEMY_STAGE'] !== undefined && isProduction(env['ALCHEMY_STAGE']) !== production) {
      throw bindingError(
        env,
        'ALCHEMY_STAGE does not match the requested application secret stage.',
      )
    }

    const { entries, keys } = appSlots(declarations, production)

    if (mapping !== keys) {
      throw bindingError(
        env,
        'AFFECT_APP_SLOT_KEYS must match the stage mapping generated from app-env.ts.',
      )
    }

    const bindings: AppBindings = {
      convex: {},
      worker: {},
    }

    for (const [index, raw] of values.entries()) {
      const entry = entries[index]

      if (entry === undefined) {
        if (raw !== undefined && raw !== '') {
          throw bindingError(
            env,
            `Unexpected value in unused application secret slot ${slots[index]}.`,
          )
        }

        continue
      }

      const [name, { consumers, required, schema }] = entry
      const secret = `APP_${production ? 'PRODUCTION' : 'PREVIEW'}_${suffix(name)}`

      if (raw === undefined || raw === '') {
        if (required) {
          throw bindingError(env, `Set the required GitHub Actions secret ${secret}.`)
        }

        continue
      }

      const decoded = Schema.is(secretLine)(raw) ? Schema.decodeExit(schema)(raw) : undefined

      if (decoded?._tag !== 'Success' || !Schema.is(secretLine)(decoded.value)) {
        throw bindingError(
          env,
          `${secret} must be a nonblank single line matching its schema in app-env.ts.`,
        )
      }

      for (const consumer of consumers) {
        if (Buffer.byteLength(decoded.value) > bindingLimits[consumer]) {
          throw bindingError(env, `${secret} exceeds the ${consumer} binding size limit.`)
        }

        bindings[consumer][name] = decoded.value
      }
    }

    return bindings
  }

export const readAlchemyAppBindings = appBindingReader(appEnv)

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
