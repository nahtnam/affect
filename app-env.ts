import type { AppSecret } from './scripts/app-env-schema'

// Map each key in the Actions step env for its declared stages, for example
// APP_API_KEY: ${{ secrets.APP_PRODUCTION_API_KEY }} in production.
export const appEnv = {
  // APP_API_KEY: { consumers: ['convex'], stages: ['production'], required: true, schema: Schema.Trim },
} as const satisfies Record<`APP_${string}`, AppSecret>
