import type { AppSecret } from './scripts/app-env-schema'

// Set APP_PRODUCTION_<suffix> or APP_PREVIEW_<suffix> in GitHub Actions for each applicable stage.
export const appEnv = {
  // APP_API_KEY: { consumers: ['convex'], stages: ['production'], required: true, schema: Schema.Trim },
} as const satisfies Record<`APP_${string}`, AppSecret>
