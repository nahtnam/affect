import { devtools } from '@tanstack/devtools-vite'
import { readFileSync } from 'node:fs'
import { assertEncryptedProfile } from './vite/encrypted-profile'
import { fileURLToPath } from 'node:url'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import tailwindcss from '@tailwindcss/vite'
import viteReact from '@vitejs/plugin-react'
import { nitro } from 'nitro/vite'
import { defineConfig } from 'vite'
import { createEncryptedProfilePlugin } from './vite/encrypted-profile-plugin'
import { createLoopbackHostGuard } from './vite/loopback-host-guard'
import { resolveServerOptions } from './vite/server-options'

const nodeProfile = (command: 'build' | 'serve') => {
  const requestedProfile = process.env['VERCEL_ENV']

  const vercelPreviewBuild =
    command === 'build' && process.env['VERCEL'] === '1' && requestedProfile === 'preview'

  const defaultProfile =
    process.env['CI'] === 'true' || process.env['GITHUB_ACTIONS'] === 'true' ? 'ci' : 'development'

  const profile =
    requestedProfile !== undefined && requestedProfile !== '' ? requestedProfile : defaultProfile

  if (!['development', 'preview', 'production', 'ci'].includes(profile)) {
    throw new Error('Unsupported Affect environment profile.')
  }

  const profileDirectory = fileURLToPath(new URL(`../../env/${profile}/`, import.meta.url))

  const previewInbox =
    vercelPreviewBuild &&
    assertEncryptedProfile({ source: readFileSync(`${profileDirectory}.env`, 'utf-8'), profile })

  return { profile, profileDirectory, previewInbox }
}

export default defineConfig(({ command, isPreview }) => {
  // Alchemy's Vite provider sets this before loading the config in its build process.
  const worker = process.env['ALCHEMY_CLOUDFLARE_VITE_INJECTED'] === '1'
  const keyless = command === 'serve' && isPreview !== true && process.env['AFFECT_LOCAL'] === '1'
  const profile = worker ? undefined : nodeProfile(command)
  const previewInbox = profile?.previewInbox ?? false

  const { host, port, portlessHost, portlessAuthority } = resolveServerOptions({
    command,
    isPreview,
    environment: {
      HOST: process.env['HOST'],
      PORT: process.env['PORT'],
      PORTLESS_URL: process.env['PORTLESS_URL'],
    },
  })

  return {
    define: {
      'import.meta.env.AFFECT_LOCAL': String(keyless && !worker),
      'import.meta.env.AFFECT_PREVIEW_INBOX': String(previewInbox),
    },
    envDir: keyless || worker ? false : '.',
    resolve: { tsconfigPaths: true },
    server: {
      host,
      port,
      // Vite replaces the default deny list when supplying additional patterns.
      fs: {
        deny: [
          '.env',
          '.env.*',
          '*.{crt,pem,key,p12,pfx,cer,der}',
          '.npmrc',
          '.yarnrc.yml',
          '**/.git/**',
          '**/.setup.local/**',
        ],
      },
      strictPort: true,
      allowedHosts: [
        'localhost',
        '127.0.0.1',
        ...(portlessHost === undefined ? [] : [portlessHost]),
      ],
    },
    preview: {
      host: '127.0.0.1',
      strictPort: true,
    },
    plugins: [
      devtools({
        removeDevtoolsOnBuild: !previewInbox,
        eventBusConfig: { enabled: false },
        consolePiping: { enabled: false },
      }),
      createLoopbackHostGuard(portlessAuthority),
      tailwindcss(),
      tanstackStart(worker ? { server: { entry: './server-worker.ts' } } : {}),
      !keyless && profile !== undefined && createEncryptedProfilePlugin(profile),
      !keyless &&
        profile !== undefined &&
        nitro({
          serverDir: 'server',
          handlers: previewInbox
            ? [
                {
                  route: '/api/affect-dev/**',
                  handler: fileURLToPath(
                    new URL('server/affect-dev/preview.server.ts', import.meta.url),
                  ),
                },
              ]
            : [],
          // Keep dotenvx's CommonJS dependencies native in Node server artifacts.
          traceDeps: ['@dotenvx/dotenvx'],
          serverAssets: [
            { baseName: 'affect-profile', dir: profile.profileDirectory, pattern: '.env' },
          ],
          routeRules: {
            '/**': {
              headers: {
                'X-Content-Type-Options': 'nosniff',
                'X-Frame-Options': 'SAMEORIGIN',
              },
            },
          },
        }),
      viteReact(),
    ],
    ssr: { noExternal: ['@convex-dev/better-auth'] },
  }
})
