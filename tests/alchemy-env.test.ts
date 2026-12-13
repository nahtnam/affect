import type { ViteProps } from '@alchemy.run/cloudflare/Website'
import type { InputProps } from 'alchemy/Input'
import { fromEffect } from 'alchemy/Output'
import { Array as Arr, Effect, Record, Redacted, Schema, SchemaGetter, String } from 'effect'
import { filter, map } from 'effect/Array'
import { env as processEnv, getBuiltinModule } from 'node:process'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import { appEnv } from '../app-env'
import type { AppSecret } from '../scripts/app-env-schema'
import { appEnvEntries } from '../scripts/app-env-schema'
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

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)))
const mapping = (...names: string[]) => encode(Arr.makeBy(16, (index) => names[index] ?? ''))

const productionSlots = (value?: string): NodeJS.ProcessEnv => ({
  ALCHEMY_STAGE: 'prod',
  AFFECT_APP_SLOT_KEYS: mapping('PRIVATE_API', 'SHARED'),
  APP_SECRET_00: value,
  APP_SECRET_01: '',
})

const readFrom = (declarations: Record<string, AppSecret>) => {
  const reader = appBindingReader(declarations)

  return (env: NodeJS.ProcessEnv, production = true) =>
    reader({ env, production, legacyDeclarationExists: false })
}

const read = readFrom(fixture)

const runMapping = (stage: string) => {
  const fs = getBuiltinModule('node:fs')
  const root = fs.mkdtempSync(`${getBuiltinModule('node:os').tmpdir()}/affect-slots-`)
  const output = `${root}/output`

  try {
    fs.writeFileSync(output, 'existing=value\n')

    const { status, stdout, stderr } = getBuiltinModule('node:child_process').spawnSync(
      'bun',
      ['--no-env-file', 'scripts/alchemy-env.ts'],
      {
        encoding: 'utf-8',
        env: { PATH: processEnv['PATH'], ALCHEMY_STAGE: stage, GITHUB_OUTPUT: output },
      },
    )

    return { status, stdout, stderr, contents: fs.readFileSync(output, 'utf-8') }
  } finally {
    fs.rmSync(root, { recursive: true })
  }
}

describe(readAlchemyAppBindings, () => {
  it.each(['prod', 'pr-12'])('appends only validated suffixes for %s', (stage) => {
    const selected = stage === 'prod' ? 'production' : 'preview'

    const entries = filter(appEnvEntries(appEnv), ([, { stages }]) =>
      Arr.contains(stages, selected),
    )

    const keys = map(entries, ([name]) => String.slice(4)(name))

    expect(runMapping(stage)).toStrictEqual({
      status: 0,
      stdout: '',
      stderr: '',
      contents: `existing=value\nkeys=${mapping(...keys)}\n`,
    })
  })

  it('rejects an invalid stage without appending to GITHUB_OUTPUT', () => {
    const result = runMapping('pr-0')

    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('ALCHEMY_STAGE')
    expect(result.contents).toBe('existing=value\n')
  })

  it('decodes each rotation and sends only selected bindings to the declared runtimes', () => {
    const provider = { CLOUDFLARE_API_TOKEN: 'fixture-token', VITE_SITE_URL: outputs.origin }
    const env = { ...productionSlots('  fixture-first  '), ...provider }

    expect(read(env)).toStrictEqual({ convex: { APP_PRIVATE_API: 'fixture-first' }, worker: {} })
    expect(env).toStrictEqual({ ...provider, ALCHEMY_STAGE: 'prod' })
    expect(read(productionSlots('fixture-second'))).toStrictEqual({
      convex: { APP_PRIVATE_API: 'fixture-second' },
      worker: {},
    })
    expect(
      read(
        {
          ALCHEMY_STAGE: 'pr-12',
          AFFECT_APP_SLOT_KEYS: mapping('LABEL', 'SHARED'),
          APP_SECRET_00: 'fixture-preview',
          APP_SECRET_01: 'fixture-shared',
        },
        false,
      ),
    ).toStrictEqual({
      convex: { APP_SHARED: 'fixture-shared' },
      worker: { APP_LABEL: 'fixture-preview', APP_SHARED: 'fixture-shared' },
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

  it('accepts an empty declaration but still checks every slot and the mapping', () => {
    const empty = readFrom({})

    expect(empty({ AFFECT_APP_SLOT_KEYS: mapping() })).toStrictEqual({ convex: {}, worker: {} })
    expect(() => empty({})).toThrow('AFFECT_APP_SLOT_KEYS')
    expect(() =>
      empty({ AFFECT_APP_SLOT_KEYS: mapping(), APP_SECRET_15: 'fixture-secret' }),
    ).toThrow(/^Unexpected value in unused application secret slot APP_SECRET_15\.$/u)
  })

  it('requires the correct stage secret and rejects supplied invalid optional values', () => {
    expect(() => read(productionSlots())).toThrow('APP_PRODUCTION_PRIVATE_API')
    expect(() =>
      read({ AFFECT_APP_SLOT_KEYS: mapping('LABEL', 'SHARED'), APP_SECRET_00: '' }, false),
    ).toThrow('APP_PREVIEW_LABEL')
    expect(() => read({ ...productionSlots('fixture-good'), APP_SECRET_01: '   ' })).toThrow(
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
    const env = productionSlots(value)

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

      expect(() => invalid(productionSlots('fixture-private'))).toThrow(
        /^APP_PRODUCTION_PRIVATE_API must be a nonblank single line matching its schema in app-env\.ts\.$/u,
      )
    }
  })

  it('checks UTF-8 bytes for every declared consumer', () => {
    expect(() => read(productionSlots(`fixture-${String.repeat(4096)('é')}`))).toThrow(
      'convex binding size limit',
    )
    expect(() =>
      read({ ...productionSlots('fixture-ok'), APP_SECRET_01: String.repeat(2501)('é') }),
    ).toThrow('worker binding size limit')
  })

  it.each([
    { AFFECT_APP_SLOT_KEYS: mapping('SHARED', 'PRIVATE_API') },
    { AFFECT_APP_SLOT_KEYS: mapping('LABEL', 'SHARED') },
    { AFFECT_APP_SLOT_KEYS: '["PRIVATE_API","SHARED"]' },
    { AFFECT_APP_SLOT_KEYS: 'fixture-not-json' },
    { APP_SECRET_15: 'fixture-secret' },
    { APP_SECRET_16: 'fixture-secret' },
    { ALCHEMY_STAGE: 'pr-12' },
    { ALCHEMY_STAGE: 'production' },
  ])('fails closed and scrubs all slots on mapping, stage or capacity errors (%#)', (overrides) => {
    const env = { ...productionSlots('fixture-secret'), ...overrides }

    expect(() => read(env)).toThrow(/^(?:AFFECT_APP_SLOT_KEYS|Unexpected|(?:Set )?ALCHEMY_STAGE)/u)
    expect(Record.keys<string, string | undefined>(env)).toStrictEqual(['ALCHEMY_STAGE'])
  })

  it.each([productionKey, fixture.APP_LABEL, fixture.APP_SHARED])(
    'reserves the built-in email token before stage selection (%#)',
    (declaration) => {
      const invalid = readFrom({ APP_CLOUDFLARE_EMAIL_TOKEN: declaration })

      expect(() => invalid({ AFFECT_APP_SLOT_KEYS: mapping() })).toThrow(
        'APP_CLOUDFLARE_EMAIL_TOKEN is reserved',
      )
    },
  )

  it('allows sixteen custom keys alongside production email and rejects a seventeenth', () => {
    const names = Arr.makeBy(16, (index) => `KEY_${index}`)
    const keys = Record.fromIterableWith(names, (name) => [`APP_${name}`, productionKey])
    const inputs = Record.fromIterableWith(names, (name) => [`APP_${name}`, 'fixture-value'])

    const env = {
      APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN: 'fixture-production-token',
      AFFECT_APP_SLOT_KEYS: mapping(...names),
      ...Record.fromIterableWith(Arr.range(0, 15), (index) => [
        `APP_SECRET_${String.padStart(2, '0')(`${index}`)}`,
        'fixture-value',
      ]),
    }

    const full = readFrom({ ...keys, APP_LABEL: fixture.APP_LABEL })
    const production = { ...env }
    expect(full(production)).toStrictEqual({ convex: inputs, worker: {} })
    expect(alchemyEmailToken(production)).toStrictEqual(productionEmail.token)

    const overflow = readFrom({ ...keys, APP_OVERFLOW: productionKey })
    expect(() => overflow({ ...env })).toThrow('16 application secrets allowed for production')
    expect(overflow({ AFFECT_APP_SLOT_KEYS: mapping() }, false)).toStrictEqual({
      convex: {},
      worker: {},
    })
  })

  it.each(['VITE_API_KEY', 'CLOUDFLARE_API_TOKEN', 'APP_lowercase', 'APP_'])(
    'rejects non-application key %s before reading a binding',
    (name) => {
      const invalid = readFrom({ [name]: productionKey })

      expect(() => invalid(productionSlots('fixture-secret'))).toThrow('app-env.ts')
    },
  )

  it('rejects duplicate stages', () => {
    const invalid = readFrom({ APP_API: { ...productionKey, stages: ['preview', 'preview'] } })

    expect(() => invalid(productionSlots('fixture-secret'))).toThrow('app-env.ts')
  })

  it('requires migration of the legacy file or aggregate secret', () => {
    const env = productionSlots('fixture-secret')

    expect(() =>
      readAlchemyAppBindings({ env: { ...env }, production: true, legacyDeclarationExists: true }),
    ).toThrow('Move .affect/env.json')
    expect(() => read({ ...env, AFFECT_HAS_LEGACY_APP_SECRETS: 'true' })).toThrow(
      'individual APP_PRODUCTION_* or APP_PREVIEW_*',
    )
    expect(() => read({ ...env, AFFECT_APP_SECRETS: 'fixture-private' })).toThrow('app-env.ts')
  })

  it('reports safe migration guidance when CI suppresses stack errors', () => {
    const probe = `
      import { readAlchemyAppBindings } from './scripts/alchemy-env'
      try {
        readAlchemyAppBindings({ env: process.env, production: true, legacyDeclarationExists: false })
      } catch {
        if (process.env.APP_SECRET_00 === undefined) process.exit(0)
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
          APP_SECRET_00: 'fixture-private',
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
