// Executed inside the disposable app container. Descriptor 3 carries only build bytes.
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { chdir, env } from 'node:process'
import cloudflare from '@alchemy.run/cloudflare-runtime/vite'
import { viteBuildOutputPlugin } from 'alchemy/Bundle/Vite'
import { PlatformServices } from 'alchemy/Util/PlatformServices'
import { Array, Effect, Schema, String } from 'effect'
import { createBuilder } from 'vite'

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

const root = path.resolve('apps/web')

chdir(root)

env['ALCHEMY_CLOUDFLARE_VITE_INJECTED'] = '1'

const capture = await Effect.runPromise(
  viteBuildOutputPlugin({ entryEnvironment: 'ssr' }).pipe(Effect.provide(PlatformServices)),
)

const define: Record<string, string> = {}

for (const key of [
  'VITE_SITE_URL',
  'VITE_CONVEX_URL',
  'VITE_CONVEX_SITE_URL',
  'VITE_POSTHOG_HOST',
  'VITE_POSTHOG_KEY',
]) {
  const value = env[key]

  if (value !== undefined) {
    define[`import.meta.env.${key}`] = Effect.runSync(encode(value))
  }
}

const builder = await createBuilder(
  {
    root,
    envDir: false,
    envPrefix: [],
    define,
    plugins: [
      cloudflare({ compatibilityDate: '2026-10-26', compatibilityFlags: ['nodejs_compat'] }),
      capture.plugin,
    ],
    logLevel: 'warn',
  },
  null,
)

await builder.buildApp()

const { base, clientDirectory, serverBundle } = await Effect.runPromise(
  capture.output.pipe(Effect.provide(PlatformServices)),
)

const bundle = await Effect.runPromise(serverBundle)

if (
  bundle === undefined ||
  path.basename(bundle.files[0].path) !== 'server-worker.js' ||
  clientDirectory !== path.join(root, 'dist/client') ||
  base !== '/'
) {
  throw new Error('Expected a server-worker.js entry and static assets at the site root.')
}

// Send bytes and relative names only. The controller validates both independently.
const files: string[] = []
const entryDirectory = path.dirname(bundle.files[0].path)

for (const file of bundle.files) {
  if (!String.endsWith('.map')(file.path)) {
    const bytes = Schema.is(Schema.String)(file.content)
      ? Buffer.from(file.content, 'utf-8')
      : Buffer.from(file.content)

    files.push(`modules/${path.relative(entryDirectory, file.path)}\t${bytes.toString('base64')}\n`)
  }
}

const addAssets = (directory: string) => {
  if (!lstatSync(directory).isDirectory()) {
    throw new Error('Worker assets must have a directory root.')
  }

  for (const name of readdirSync(directory)) {
    const filename = path.join(directory, name)
    const stat = lstatSync(filename)

    if (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1)) {
      throw new Error('Worker assets must be directories or regular files with a single link.')
    }

    if (
      (String.startsWith('.')(name) && name !== '.well-known' && name !== '.assetsignore') ||
      String.endsWith('.map')(name)
    ) {
      continue
    }

    if (stat.isDirectory()) {
      addAssets(filename)
    } else {
      files.push(
        `assets/${path.relative(clientDirectory, filename)}\t${readFileSync(filename).toString('base64')}\n`,
      )
    }
  }
}

addAssets(clientDirectory)

writeFileSync(3, Array.join(files, ''))
