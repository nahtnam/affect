import type { EnvDefinition } from 'convex/server'
import { v } from 'convex/values'
import { Array, Record } from 'effect'

import { appEnv } from '../app-env'
import type { AppSecret } from '../scripts/app-env-schema'
import { appEnvEntries } from '../scripts/app-env-schema'

// Explicit browser-safe additions; the CLI supplies the canonical Convex URLs.
export const publicEnv = ['VITE_SITE_URL', 'VITE_POSTHOG_HOST', 'VITE_POSTHOG_KEY'] as const

// One native definition covers local, preview and production. The deploy reader enforces
// stage-specific requirements.
export const convexValidators = <T extends Record<string, AppSecret>>(declarations: T) => {
  type ConvexKey = {
    [K in keyof T]: 'convex' extends T[K]['consumers'][number] ? K : never
  }[keyof T & string]

  const optionalString = v.optional(v.string())

  const entries = Array.filter(appEnvEntries(declarations), ([, { consumers }]) =>
    Array.contains(consumers, 'convex'),
  )

  const validators: Record<ConvexKey, typeof optionalString> = Record.fromIterableWith(
    entries,
    ([name]) => [name, optionalString],
  )

  return validators
}

export const appValidators = convexValidators(appEnv)

export default {
  ...appValidators,
  BETTER_AUTH_SECRET: v.string(),
  CLOUDFLARE_ACCOUNT_ID: v.string(),
  CLOUDFLARE_API_TOKEN: v.string(),
  EMAIL_FROM: v.string(),
  EMAIL_FROM_NAME: v.optional(v.string()),
  POSTHOG_HOST: v.optional(v.string()),
  // The component requires a string; an empty token disables analytics.
  POSTHOG_PROJECT_TOKEN: v.string(),
  PREVIEW_EMAIL_ALLOWED_RECIPIENTS: v.optional(v.string()),
  PREVIEW_EMAIL_DELIVERY_DISABLED: v.optional(v.string()),
  PREVIEW_INBOX_CLOUD_URL: v.optional(v.string()),
  PREVIEW_INBOX_SECRET: v.optional(v.string()),
  SITE_URL: v.string(),
  TRUSTED_ORIGINS: v.string(),
} satisfies EnvDefinition
