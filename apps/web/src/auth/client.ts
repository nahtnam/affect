import { convexClient } from '@convex-dev/better-auth/client/plugins'
import { adminClient, emailOTPClient } from 'better-auth/client/plugins'
import { createAuthClient } from 'better-auth/react'
import { String as EffectString } from 'effect'

export const authClient = createAuthClient({
  plugins: [convexClient(), emailOTPClient(), adminClient()],
})

export const hasAdminRole = (role: string | null | undefined) =>
  EffectString.split(role ?? '', ',').includes('admin')
