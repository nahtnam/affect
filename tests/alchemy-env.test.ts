import type { ViteProps } from '@alchemy.run/cloudflare/Website'
import type { InputProps } from 'alchemy/Input'
import { fromEffect } from 'alchemy/Output'
import { Array as Arr, Effect, Record, Redacted, Schema, SchemaGetter, String } from 'effect'
import { env as processEnv, getBuiltinModule } from 'node:process'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import type { AppSecret } from '../scripts/app-env-schema'
import { convexValidators, publicEnv as publicKeys } from '../convex/envDefinition'
import {
  alchemyBindings,
  alchemyEmailToken,
  appBindingReader,
  readAlchemyAppBindings,
  readAlchemyEnv,
} from '../scripts/alchemy-env'

const productionEmail = {
  sender: 'auth@mail.example.test',
  token: Redacted.make('fixture-production-token'),
}

const outputs = {
  origin: 'https://affect.example.test',
  accountId: 'fixture-account-id',
  authSecret: Redacted.make('fixture-auth-secret'),
  email: productionEmail,
}

const urls = {
  convexUrl: 'https://affect.convex.cloud',
  convexSiteUrl: 'https://affect.convex.site',
}

const productionKey = {
  consumers: ['convex'],
  stages: ['production'],
  required: true,
  schema: Schema.Trim.check(Schema.isPattern(/^fixture-/u)),
} as const satisfies AppSecret

const fixture = {
  APP_PRIVATE_API: productionKey,
  APP_LABEL: {
    consumers: ['worker'],
    stages: ['preview'],
    required: true,
    schema: Schema.String,
  },
  APP_SHARED: {
    consumers: ['worker', 'convex'],
    stages: ['preview', 'production'],
    required: false,
    schema: Schema.String,
  },
} as const satisfies Record<string, AppSecret>

const productionInputs = (value?: string): NodeJS.ProcessEnv => ({
  ALCHEMY_STAGE: 'prod',
  APP_PRIVATE_API: value,
  APP_SHARED: '',
})

const readFrom = (declarations: Record<string, AppSecret>) => {
  const reader = appBindingReader(declarations)

  return (env: NodeJS.ProcessEnv, production = true) =>
    reader({ env, production, legacyDeclarationExists: false })
}

const read = readFrom(fixture)

describe(readAlchemyAppBindings, () => {
  it('decodes each rotation and sends only selected bindings to the declared runtimes', () => {
    const provider = { CLOUDFLARE_API_TOKEN: 'fixture-token', VITE_SITE_URL: outputs.origin }
    const env = { ...productionInputs('  fixture-first  '), ...provider }

    expect(read(env)).toStrictEqual({ convex: { APP_PRIVATE_API: 'fixture-first' }, worker: {} })
    expect(env).toStrictEqual({ ...provider, ALCHEMY_STAGE: 'prod' })
    expect(read(productionInputs('fixture-second'))).toStrictEqual({
      convex: { APP_PRIVATE_API: 'fixture-second' },
      worker: {},
    })

    const preview = {
      ALCHEMY_STAGE: 'pr-12',
      APP_SHARED: 'fixture-shared',
      APP_LABEL: 'fixture-preview',
    }

    expect(read(preview, false)).toStrictEqual({
      convex: { APP_SHARED: 'fixture-shared' },
      worker: { APP_LABEL: 'fixture-preview', APP_SHARED: 'fixture-shared' },
    })
    expect(preview).toStrictEqual({ ALCHEMY_STAGE: 'pr-12' })
  })

  it('adds a key without shifting existing values and accepts more than sixteen names', () => {
    const names = Arr.makeBy(24, (index) => `APP_KEY_${index}`)
    const keys = Record.fromIterableWith(names, (name) => [name, productionKey])
    const inputs = Record.fromIterableWith(names, (name) => [name, `fixture-${name}`])
    const expanded = readFrom({ ...keys, ...fixture })
    const env = { ...productionInputs('fixture-original'), ...inputs }

    expect(expanded(env)).toStrictEqual({
      convex: { ...inputs, APP_PRIVATE_API: 'fixture-original' },
      worker: {},
    })
    expect(env).toStrictEqual({ ALCHEMY_STAGE: 'prod' })
    expect(expanded({ APP_LABEL: 'fixture-preview' }, false)).toStrictEqual({
      convex: {},
      worker: { APP_LABEL: 'fixture-preview' },
    })
  })

  it('derives native optional validators for Convex consumers only', () => {
    const settings = convexValidators(fixture)

    expectTypeOf<keyof typeof settings>().toEqualTypeOf<'APP_PRIVATE_API' | 'APP_SHARED'>()

    expect(settings).toMatchObject({
      APP_PRIVATE_API: { kind: 'string', isOptional: 'optional' },
      APP_SHARED: { kind: 'string', isOptional: 'optional' },
    })
    expect(settings).not.toHaveProperty('APP_LABEL')
    expect(publicKeys).toStrictEqual(['VITE_SITE_URL', 'VITE_POSTHOG_HOST', 'VITE_POSTHOG_KEY'])
  })

  it('accepts empty declarations and scrubs unused empty inputs', () => {
    const empty = readFrom({})
    const env = { APP_UNUSED: '', APP_ANOTHER: undefined }

    expect(empty(env)).toStrictEqual({ convex: {}, worker: {} })
    expect(env).toStrictEqual({})
    expect(() => empty({ APP_UNUSED: 'fixture-private' })).toThrow('Unexpected application secret')
  })

  it('requires the correct stage secret and rejects supplied invalid optional values', () => {
    expect(() => read(productionInputs())).toThrow('APP_PRODUCTION_PRIVATE_API')
    expect(() => read({ APP_LABEL: '' }, false)).toThrow('APP_PREVIEW_LABEL')
    expect(() => read({ ...productionInputs('fixture-good'), APP_SHARED: '   ' })).toThrow(
      'APP_PRODUCTION_SHARED',
    )
  })

  it.each([
    'private-marker',
    'fixture-secret\n',
    'fixture-\r',
    'fixture-\u0000',
    'fixture-\u2028',
    'fixture-\u2029',
  ])('rejects bad input before normalization without exposing it (%#)', (value) => {
    const env = productionInputs(value)

    expect(() => read(env)).toThrow(
      /^APP_PRODUCTION_PRIVATE_API must be a nonblank single line matching its schema in app-env\.ts\.$/u,
    )
    expect(env).toStrictEqual({ ALCHEMY_STAGE: 'prod' })
  })

  it('rejects non-line schema output and does not expose a throwing decoder cause', () => {
    for (const schema of [
      Schema.String.pipe(
        Schema.decodeTo(Schema.String, {
          decode: SchemaGetter.transform((value) => `${value}\n`),
          encode: SchemaGetter.passthrough(),
        }),
      ),
      Schema.String.check(
        Schema.makeFilter((value) => {
          throw new Error(value)
        }),
      ),
    ]) {
      const invalid = readFrom({ ...fixture, APP_PRIVATE_API: { ...productionKey, schema } })

      expect(() => invalid(productionInputs('fixture-private'))).toThrow(
        /^APP_PRODUCTION_PRIVATE_API must be a nonblank single line matching its schema in app-env\.ts\.$/u,
      )
    }
  })

  it('checks UTF-8 bytes for every declared consumer', () => {
    expect(() => read(productionInputs(`fixture-${String.repeat(4096)('é')}`))).toThrow(
      'convex binding size limit',
    )
    expect(() =>
      read({ ...productionInputs('fixture-ok'), APP_SHARED: String.repeat(2501)('é') }),
    ).toThrow('worker binding size limit')
  })

  it.each([
    { APP_UNKNOWN: 'fixture-private' },
    { APP_lowercase: 'fixture-private' },
    { APP_PRODUCTION_PRIVATE_API: 'fixture-private' },
    { APP_PREVIEW_LABEL: 'fixture-private' },
    { APP_LABEL: 'fixture-private' },
    { APP_UNKNOWN: '   ' },
  ])('rejects and scrubs undeclared or wrong-stage inputs without echoing them (%#)', (extra) => {
    const env = { ...productionInputs('fixture-good'), ...extra, APP_SHARED: 'fixture-shared' }

    expect(() => read(env)).toThrow(
      /^Unexpected application secret\. Check the production workflow mappings against app-env\.ts\.$/u,
    )
    expect(env).toStrictEqual({ ALCHEMY_STAGE: 'prod' })
  })

  it('rejects production-only values alongside valid preview inputs', () => {
    const env = {
      ALCHEMY_STAGE: 'pr-12',
      APP_LABEL: 'fixture-preview',
      APP_PRIVATE_API: 'fixture-private',
    }

    expect(() => read(env, false)).toThrow('Unexpected application secret')
    expect(env).toStrictEqual({ ALCHEMY_STAGE: 'pr-12' })
  })

  it.each(['pr-12', 'pr-0', 'production', ''])(
    'scrubs inputs on a stage mismatch or invalid stage (%#)',
    (stage) => {
      const env = { ...productionInputs('fixture-private'), ALCHEMY_STAGE: stage }

      expect(() => read(env)).toThrow(/^(?:Set )?ALCHEMY_STAGE/u)
      expect(env).toStrictEqual({ ALCHEMY_STAGE: stage })
    },
  )

  it('aborts if it cannot clear a mapped input and still scrubs the others', () => {
    const env = productionInputs('fixture-private')
    Object.defineProperty(env, 'APP_PRIVATE_API', { configurable: false })

    expect(() => read(env)).toThrow('Could not clear application secrets')
    expect(env).not.toHaveProperty('APP_SHARED')
  })

  it.each([productionKey, fixture.APP_LABEL, fixture.APP_SHARED])(
    'reserves the built-in email token before stage selection (%#)',
    (declaration) => {
      for (const name of ['APP_CLOUDFLARE_EMAIL_TOKEN', 'APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN']) {
        const invalid = readFrom({ [name]: declaration })
        const env = productionInputs('fixture-private')

        expect(() => invalid(env)).toThrow(`${name} is reserved`)
        expect(env).toStrictEqual({ ALCHEMY_STAGE: 'prod' })
      }
    },
  )

  it.each(['VITE_API_KEY', 'CLOUDFLARE_API_TOKEN', 'APP_lowercase', 'APP_'])(
    'rejects non-application key %s before reading a binding',
    (name) => {
      const invalid = readFrom({ [name]: productionKey })

      expect(() => invalid(productionInputs('fixture-secret'))).toThrow('app-env.ts')
    },
  )

  it('rejects duplicate stages', () => {
    const invalid = readFrom({ APP_API: { ...productionKey, stages: ['preview', 'preview'] } })

    expect(() => invalid(productionInputs('fixture-secret'))).toThrow('app-env.ts')
  })

  it('requires migration of the legacy file or aggregate secret', () => {
    const env = productionInputs('fixture-secret')

    expect(() =>
      readAlchemyAppBindings({ env, production: true, legacyDeclarationExists: true }),
    ).toThrow('Move .affect/env.json')
    expect(env).toStrictEqual({ ALCHEMY_STAGE: 'prod' })
    expect(() => read({ AFFECT_HAS_LEGACY_APP_SECRETS: 'true' })).toThrow(
      'individual APP_PRODUCTION_* or APP_PREVIEW_*',
    )

    const legacy = { ...productionInputs('fixture-secret'), AFFECT_APP_SECRETS: 'fixture-private' }
    expect(() => read(legacy)).toThrow('app-env.ts')
    expect(legacy).toStrictEqual({ ALCHEMY_STAGE: 'prod' })
  })

  it('reports safe migration guidance when CI suppresses stack errors', () => {
    const probe = `
      import { readAlchemyAppBindings } from './scripts/alchemy-env'
      try {
        readAlchemyAppBindings({ env: process.env, production: true, legacyDeclarationExists: false })
      } catch {
        if (process.env.APP_PRIVATE_API === undefined) process.exit(0)
      }
      process.exit(1)
    `

    const result = getBuiltinModule('node:child_process').spawnSync(
      'bun',
      ['--no-env-file', '-e', probe],
      {
        encoding: 'utf-8',
        env: {
          PATH: processEnv['PATH'],
          GITHUB_ACTIONS: 'true',
          AFFECT_HAS_LEGACY_APP_SECRETS: 'true',
          APP_PRIVATE_API: 'fixture-private',
        },
      },
    )

    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('Move .affect/env.json declarations to app-env.ts')
    expect(result.stderr).not.toContain('fixture-private')
  })
})

describe('Alchemy application inputs', () => {
  it('disables app email in previews even if a production delivery token is available', () => {
    const settings = readAlchemyEnv({
      env: { APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN: 'fixture-production-token' },
      production: false,
    })

    const { backendEnv } = alchemyBindings({ settings, outputs })

    expect(backendEnv.EMAIL_FROM).toBe('')
    expect(Redacted.value(backendEnv.CLOUDFLARE_API_TOKEN)).toBe('')
    expect(backendEnv.PREVIEW_EMAIL_DELIVERY_DISABLED).toBe('true')
  })

  it('requires a nonblank production email token and redacts its value', () => {
    expect(() => alchemyEmailToken({ APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN: '  ' })).toThrow(
      'APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN',
    )
    expect(
      alchemyEmailToken({ APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN: 'fixture-production-token' }),
    ).toStrictEqual(productionEmail.token)
  })

  it('requires the PostHog settings as a pair', () => {
    expect(() =>
      readAlchemyEnv({
        env: { POSTHOG_HOST: 'https://events.example.test' },
        production: true,
      }),
    ).toThrow('Set both POSTHOG_HOST and POSTHOG_KEY, or omit both.')
    expect(() => readAlchemyEnv({ env: { POSTHOG_KEY: 'fixture-key' }, production: true })).toThrow(
      'Set both POSTHOG_HOST and POSTHOG_KEY, or omit both.',
    )
  })

  it.each([
    { kind: 'HTTP', host: 'http://events.example.test' },
    { kind: 'credentials', host: 'https://user:fixture-password@events.example.test' },
    { kind: 'path', host: 'https://events.example.test/ingest/..' },
    { kind: 'query', host: 'https://events.example.test/?' },
    { kind: 'fragment', host: 'https://events.example.test/#' },
    { kind: 'backslash', host: 'https://events.example.test\\' },
    { kind: 'line breaks', host: 'https://events.example.test\r\n' },
    { kind: 'invalid port', host: 'https://events.example.test:65536' },
  ])('rejects a PostHog URL with $kind', ({ host }) => {
    expect(() =>
      readAlchemyEnv({
        env: { POSTHOG_HOST: host, POSTHOG_KEY: 'fixture-key' },
        production: true,
      }),
    ).toThrow(
      /^POSTHOG_HOST must be an HTTPS origin without credentials, a path, a query, or a fragment\.$/u,
    )
  })

  it.each([
    { kind: 'blank', key: '  ' },
    { kind: 'control-bearing', key: 'fixture-key\u0000' },
  ])('rejects a $kind PostHog key', ({ key }) => {
    expect(() =>
      readAlchemyEnv({
        env: { POSTHOG_HOST: 'https://events.example.test', POSTHOG_KEY: key },
        production: true,
      }),
    ).toThrow(/^POSTHOG_KEY must be a nonblank PostHog project key without control characters\.$/u)
  })
})

describe('Alchemy application bindings', () => {
  it('omits optional settings and binds an empty redacted analytics token by default', () => {
    const settings = readAlchemyEnv({ env: {}, production: true })
    const { backendEnv, publicEnv } = alchemyBindings({ settings, outputs })

    expect(backendEnv).toStrictEqual({
      BETTER_AUTH_SECRET: outputs.authSecret,
      CLOUDFLARE_ACCOUNT_ID: outputs.accountId,
      CLOUDFLARE_API_TOKEN: productionEmail.token,
      EMAIL_FROM: productionEmail.sender,
      SITE_URL: outputs.origin,
      TRUSTED_ORIGINS: outputs.origin,
      POSTHOG_PROJECT_TOKEN: Redacted.make(''),
    })
    expect(publicEnv(urls)).toStrictEqual({
      VITE_SITE_URL: outputs.origin,
      VITE_CONVEX_URL: urls.convexUrl,
      VITE_CONVEX_SITE_URL: urls.convexSiteUrl,
    })
  })

  it('requires generated production email outputs', () => {
    const settings = readAlchemyEnv({ env: {}, production: true })

    expect(() => alchemyBindings({ settings, outputs: { ...outputs, email: undefined } })).toThrow(
      'Production requires generated email bindings.',
    )
  })

  it('copies only allowlisted settings to Vite, even with ambient credentials', () => {
    const settings = readAlchemyEnv({
      env: {
        EMAIL_FROM_NAME: '  Affect Team  ',
        POSTHOG_HOST: 'https://Events.example.test:443/',
        POSTHOG_KEY: '  fixture-public-key  ',
        CLOUDFLARE_API_TOKEN: 'fixture-provider-token',
        PREVIEW_INBOX_SECRET: 'fixture-inbox-secret',
        VITE_UNRELATED: 'fixture-unrelated',
        VITE_CONVEX_URL: 'https://wrong.example.test',
      },
      production: false,
    })

    const { backendEnv, publicEnv } = alchemyBindings({ settings, outputs })

    expect({
      name: backendEnv.EMAIL_FROM_NAME,
      host: backendEnv.POSTHOG_HOST,
      key: Redacted.value(backendEnv.POSTHOG_PROJECT_TOKEN),
    }).toStrictEqual({
      name: 'Affect Team',
      host: 'https://events.example.test',
      key: 'fixture-public-key',
    })
    expect(backendEnv).not.toHaveProperty('PREVIEW_INBOX_SECRET')
    expect(backendEnv).not.toHaveProperty('PREVIEW_INBOX_CLOUD_URL')
    expect(publicEnv(urls)).toStrictEqual({
      VITE_SITE_URL: outputs.origin,
      VITE_CONVEX_URL: urls.convexUrl,
      VITE_CONVEX_SITE_URL: urls.convexSiteUrl,
      VITE_POSTHOG_HOST: 'https://events.example.test',
      VITE_POSTHOG_KEY: 'fixture-public-key',
    })
  })

  it('passes lazy provider outputs through by identity with their inferred types', () => {
    const resolve = vi.fn<() => void>()

    const deferred = <T>(value: T) =>
      fromEffect(
        Effect.sync(() => {
          resolve()

          return value
        }),
      )

    const authSecret = deferred(outputs.authSecret)
    const origin = deferred(outputs.origin)
    const accountId = deferred(outputs.accountId)
    const sender = deferred(productionEmail.sender)
    const token = deferred(productionEmail.token)
    const convexUrl = deferred(urls.convexUrl)
    const convexSiteUrl = deferred(urls.convexSiteUrl)

    const { backendEnv, publicEnv } = alchemyBindings({
      settings: readAlchemyEnv({ env: {}, production: true }),
      outputs: {
        authSecret,
        origin,
        accountId,
        email: { sender, token },
      },
    })

    const viteEnv = publicEnv({ convexUrl, convexSiteUrl })

    expect(resolve).not.toHaveBeenCalled()
    expect([
      backendEnv.BETTER_AUTH_SECRET === authSecret,
      backendEnv.CLOUDFLARE_ACCOUNT_ID === accountId,
      backendEnv.EMAIL_FROM === sender,
      backendEnv.CLOUDFLARE_API_TOKEN === token,
      backendEnv.SITE_URL === origin,
      backendEnv.TRUSTED_ORIGINS === origin,
      viteEnv.VITE_SITE_URL === origin,
      viteEnv.VITE_CONVEX_URL === convexUrl,
      viteEnv.VITE_CONVEX_SITE_URL === convexSiteUrl,
    ]).not.toContain(false)
    expectTypeOf(backendEnv.BETTER_AUTH_SECRET).toEqualTypeOf(authSecret)
    expectTypeOf(backendEnv.CLOUDFLARE_ACCOUNT_ID).toEqualTypeOf(accountId)
    expectTypeOf(backendEnv.EMAIL_FROM).toEqualTypeOf<string | typeof sender>()
    expectTypeOf(backendEnv.CLOUDFLARE_API_TOKEN).toEqualTypeOf<Redacted.Redacted | typeof token>()
    expectTypeOf(viteEnv.VITE_CONVEX_URL).toEqualTypeOf(convexUrl)
    expectTypeOf(viteEnv.VITE_CONVEX_SITE_URL).toEqualTypeOf(convexSiteUrl)
    expectTypeOf(viteEnv).toExtend<InputProps<ViteProps<typeof viteEnv>>['env']>()
  })
})
