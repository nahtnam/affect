import type { ViteProps } from '@alchemy.run/cloudflare/Website'
import type { InputProps } from 'alchemy/Input'
import { fromEffect } from 'alchemy/Output'
import { Effect, Redacted } from 'effect'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import {
  alchemyAppBindings,
  alchemyBindings,
  alchemyEmailToken,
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

describe(alchemyAppBindings, () => {
  const declared = `{
    "APP_PRIVATE_API": { "stages": ["production"], "consumers": ["convex"] },
    "APP_PREVIEW_LABEL": { "stages": ["preview"], "consumers": ["worker"] }
  }`

  const values = '{"APP_PRIVATE_API":"fixture-prod","APP_PREVIEW_LABEL":"fixture-preview"}'

  it('routes only the declared bindings for the selected stage and consumer', () => {
    expect(alchemyAppBindings({ declarations: declared, values, production: true })).toStrictEqual({
      convex: { APP_PRIVATE_API: 'fixture-prod' },
      worker: {},
    })
    expect(alchemyAppBindings({ declarations: declared, values, production: false })).toStrictEqual(
      {
        convex: {},
        worker: { APP_PREVIEW_LABEL: 'fixture-preview' },
      },
    )
  })

  it('rejects undeclared public keys and missing stage values without printing secrets', () => {
    expect(() =>
      alchemyAppBindings({
        declarations: '{"VITE_PRIVATE_API":{"consumers":["worker"],"stages":["production"]}}',
        values,
        production: true,
      }),
    ).toThrow(/^\.affect\/env\.json has an invalid format\.$/u)
    expect(() =>
      alchemyAppBindings({ declarations: declared, values: '{}', production: true }),
    ).toThrow('Set APP_PRIVATE_API in the production application secret.')
  })
})

describe('Alchemy application inputs', () => {
  it('disables app email in previews even if a production delivery token is available', () => {
    const settings = readAlchemyEnv({
      env: { AFFECT_EMAIL_TOKEN: 'fixture-production-token' },
      production: false,
    })

    const { backendEnv } = alchemyBindings({ settings, outputs })

    expect(backendEnv.EMAIL_FROM).toBe('')
    expect(Redacted.value(backendEnv.CLOUDFLARE_API_TOKEN)).toBe('')
    expect(backendEnv.PREVIEW_EMAIL_DELIVERY_DISABLED).toBe('true')
  })

  it('requires a nonblank production email token and redacts its value', () => {
    expect(() => alchemyEmailToken({ AFFECT_EMAIL_TOKEN: '  ' })).toThrow('AFFECT_EMAIL_TOKEN')
    expect(alchemyEmailToken({ AFFECT_EMAIL_TOKEN: 'fixture-production-token' })).toStrictEqual(
      productionEmail.token,
    )
  })

  it('requires the PostHog settings as a pair', () => {
    expect(() =>
      readAlchemyEnv({
        env: { AFFECT_POSTHOG_HOST: 'https://events.example.test' },
        production: true,
      }),
    ).toThrow('Set both AFFECT_POSTHOG_HOST and AFFECT_POSTHOG_KEY, or omit both.')
    expect(() =>
      readAlchemyEnv({ env: { AFFECT_POSTHOG_KEY: 'fixture-key' }, production: true }),
    ).toThrow('Set both AFFECT_POSTHOG_HOST and AFFECT_POSTHOG_KEY, or omit both.')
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
        env: { AFFECT_POSTHOG_HOST: host, AFFECT_POSTHOG_KEY: 'fixture-key' },
        production: true,
      }),
    ).toThrow(
      /^AFFECT_POSTHOG_HOST must be an HTTPS origin without credentials, a path, a query, or a fragment\.$/u,
    )
  })

  it.each([
    { kind: 'blank', key: '  ' },
    { kind: 'control-bearing', key: 'fixture-key\u0000' },
  ])('rejects a $kind PostHog key', ({ key }) => {
    expect(() =>
      readAlchemyEnv({
        env: { AFFECT_POSTHOG_HOST: 'https://events.example.test', AFFECT_POSTHOG_KEY: key },
        production: true,
      }),
    ).toThrow(
      /^AFFECT_POSTHOG_KEY must be a nonblank PostHog project key without control characters\.$/u,
    )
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
        AFFECT_EMAIL_FROM_NAME: '  Affect Team  ',
        AFFECT_POSTHOG_HOST: 'https://Events.example.test:443/',
        AFFECT_POSTHOG_KEY: '  fixture-public-key  ',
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
