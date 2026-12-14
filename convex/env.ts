import type { EnvFromDefinition } from 'convex/server'
import { Config, ConfigProvider, Effect, Record, Redacted, Schema, String } from 'effect'
import { every, map } from 'effect/Array'

import { appName } from '../app-config'
import { env } from './_generated/server'
import type envDefinition from './envDefinition'
import { appValidators } from './envDefinition'
import { isPreviewEmailAddress } from './lib/previewEmailAddress'

// The generated env proxy supports named reads even before the next native codegen.
export const appSecret = (name: keyof typeof appValidators) => {
  if (!Record.has(appValidators, name)) {
    throw new Error('Declare this application secret for Convex in app-env.ts.')
  }

  const current: EnvFromDefinition<typeof envDefinition> = env
  const value = current[name]

  return value === undefined ? undefined : Redacted.make(value)
}

export const isEmailCaptureDisabled = () =>
  env.PREVIEW_EMAIL_DELIVERY_DISABLED !== undefined ||
  env.PREVIEW_EMAIL_ALLOWED_RECIPIENTS !== undefined

// Undefined preserves ordinary delivery. An empty list denies every recipient.
export const previewEmailRecipients = (): readonly string[] | undefined => {
  if (env.PREVIEW_EMAIL_DELIVERY_DISABLED !== undefined) {
    return []
  }

  const allowed = env.PREVIEW_EMAIL_ALLOWED_RECIPIENTS

  if (allowed === undefined) {
    return undefined
  }

  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(allowed)) {
    return []
  }

  const addresses = map(String.split(allowed, ','), String.trim)

  return every(addresses, isPreviewEmailAddress) ? map(addresses, String.toLowerCase) : []
}

const provider = Effect.sync(() =>
  ConfigProvider.fromEnvRecord({
    BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET,
    CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID,
    CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN,
    EMAIL_FROM: env.EMAIL_FROM,
    EMAIL_FROM_NAME: env.EMAIL_FROM_NAME,
    POSTHOG_HOST: env.POSTHOG_HOST,
    POSTHOG_PROJECT_TOKEN: env.POSTHOG_PROJECT_TOKEN,
    SITE_URL: env.SITE_URL,
    TRUSTED_ORIGINS: env.TRUSTED_ORIGINS,
  }),
)

const HttpUrl = Schema.URLFromString.check(
  Schema.makeFilter(
    (url) =>
      ['http:', 'https:'].includes(url.protocol) && url.username === '' && url.password === '',
    { expected: 'an HTTP(S) URL without credentials' },
  ),
)

const Origin = HttpUrl.check(
  Schema.makeFilter((url) => url.pathname === '/' && url.search === '' && url.hash === '', {
    expected: 'an origin without a path, query, or fragment',
  }),
)

const authConfig = Config.all({
  BETTER_AUTH_SECRET: Config.schema(
    Schema.Redacted(Schema.Trimmed.check(Schema.isMinLength(32))),
    'BETTER_AUTH_SECRET',
  ),
  SITE_URL: Config.schema(Origin, 'SITE_URL'),
  TRUSTED_ORIGINS: Config.Array(Origin, 'TRUSTED_ORIGINS'),
})

export const authEnvironment = provider.pipe(Effect.flatMap((current) => authConfig.parse(current)))

const emailConfig = Config.schema(
  Schema.Struct({
    CLOUDFLARE_ACCOUNT_ID: Schema.Trim.check(Schema.isMinLength(1)),
    CLOUDFLARE_API_TOKEN: Schema.Redacted(Schema.Trim.check(Schema.isMinLength(1))),
    EMAIL_FROM: Schema.Trim.check(Schema.isMinLength(1)),
  }),
)

// Validate before trimming so leading/trailing header controls cannot disappear.
const emailSenderNameConfig = Config.schema(
  Schema.Struct({
    EMAIL_FROM_NAME: Schema.optionalKey(
      Schema.String.check(
        Schema.makeFilter((name) => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(name), {
          expected: 'a sender name without control characters or line separators',
        }),
      ),
    ),
  }),
)

export const emailSenderName = provider.pipe(
  Effect.flatMap((current) => emailSenderNameConfig.parse(current)),
  Effect.map((settings) => String.trim(settings.EMAIL_FROM_NAME ?? '') || appName),
)

export const matchesEmailDeployment = (cloudUrl: string) =>
  Effect.sync(() => env.CONVEX_CLOUD_URL === cloudUrl)

export const emailPreviewSender = Effect.sync(() => {
  const sender = String.trim(env.EMAIL_FROM ?? '')

  return sender === '' ? undefined : sender
})

export const emailEnvironment = provider.pipe(
  Effect.flatMap((current) => emailConfig.parse(current)),
)

const tracingConfig = Config.schema(
  Schema.Struct({
    POSTHOG_HOST: HttpUrl,
    POSTHOG_PROJECT_TOKEN: Schema.Redacted(Schema.Trim.check(Schema.isMinLength(1))),
  }),
)

export const tracingEnvironment = provider.pipe(
  Effect.flatMap((current) => tracingConfig.parse(current)),
  Effect.option,
)
