import { inspect } from 'node:util'
import type { ViteProps } from '@alchemy.run/cloudflare/Website'
import type { InputProps } from 'alchemy/Input'
import { fromEffect } from 'alchemy/Output'
import { Effect, Redacted, Schema } from 'effect'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import { alchemyBindings, alchemyEnvKeys, readAlchemyEnv } from '../scripts/alchemy-env'

const production = { production: true, rehearsal: false, previewRecipients: [] }

const preview = {
  production: false,
  rehearsal: false,
  previewRecipients: ['reviewer@example.test'],
}

const publicPreview = { ...preview, previewRecipients: [] }
const rehearsal = { ...publicPreview, rehearsal: true }

const previewEmailEnv = {
  AFFECT_PREVIEW_EMAIL_FROM: 'preview+auth@example.test',
  AFFECT_PREVIEW_EMAIL_TOKEN: 'fixture-preview-token',
}

const rehearsalEmailEnv = {
  AFFECT_REHEARSAL_EMAIL_FROM: 'rehearsal@example.test',
  AFFECT_REHEARSAL_EMAIL_TOKEN: 'fixture-rehearsal-token',
}

const emailEnv = { ...previewEmailEnv, ...rehearsalEmailEnv }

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

describe('Alchemy application inputs', () => {
  it('disables email and skips real delivery credentials in ordinary public previews', () => {
    const settings = readAlchemyEnv({ env: previewEmailEnv, target: publicPreview })
    const { backendEnv } = alchemyBindings({ settings, outputs })

    if (settings.production) {
      throw new Error('Expected preview settings.')
    }

    expect(settings.email.sender).toBe('')
    expect(Redacted.value(settings.email.token)).toBe('')
    expect(backendEnv.PREVIEW_EMAIL_DELIVERY_DISABLED).toBe('true')
    expect(alchemyEnvKeys(publicPreview)).not.toContain('AFFECT_PREVIEW_EMAIL_TOKEN')
  })

  it('restricts delivery to explicit preview recipients and keeps production unrestricted', () => {
    expect(
      alchemyBindings({
        settings: readAlchemyEnv({ env: previewEmailEnv, target: preview }),
        outputs,
      }).backendEnv.PREVIEW_EMAIL_ALLOWED_RECIPIENTS,
    ).toBe('reviewer@example.test')
    expect(
      alchemyBindings({
        settings: readAlchemyEnv({ env: {}, target: production }),
        outputs,
      }).backendEnv.PREVIEW_EMAIL_DELIVERY_DISABLED,
    ).toBeUndefined()
  })

  it('lists only the externally supplied app environment names', () => {
    const common = ['AFFECT_EMAIL_FROM_NAME', 'AFFECT_POSTHOG_HOST', 'AFFECT_POSTHOG_KEY']
    expect(alchemyEnvKeys(production)).toStrictEqual(common)
    expect(alchemyEnvKeys(preview)).toStrictEqual([
      ...common,
      'AFFECT_PREVIEW_EMAIL_FROM',
      'AFFECT_PREVIEW_EMAIL_TOKEN',
    ])
    expect(alchemyEnvKeys(rehearsal)).toStrictEqual([
      ...common,
      'AFFECT_REHEARSAL_EMAIL_FROM',
      'AFFECT_REHEARSAL_EMAIL_TOKEN',
    ])
  })

  it('ignores both preview email families in production', () => {
    const settings = readAlchemyEnv({
      env: { ...emailEnv, AFFECT_REHEARSAL_EMAIL_FROM: 'invalid', AFFECT_PREVIEW_EMAIL_TOKEN: '' },
      target: production,
    })

    expect(settings.email).toBeUndefined()
    expect(alchemyBindings({ settings, outputs }).backendEnv).toMatchObject({
      EMAIL_FROM: productionEmail.sender,
      CLOUDFLARE_API_TOKEN: productionEmail.token,
    })
  })

  it.each([
    {
      mode: 'preview',
      target: preview,
      sender: previewEmailEnv.AFFECT_PREVIEW_EMAIL_FROM,
      token: previewEmailEnv.AFFECT_PREVIEW_EMAIL_TOKEN,
    },
    {
      mode: 'rehearsal',
      target: rehearsal,
      sender: rehearsalEmailEnv.AFFECT_REHEARSAL_EMAIL_FROM,
      token: rehearsalEmailEnv.AFFECT_REHEARSAL_EMAIL_TOKEN,
    },
  ])('uses only the selected $mode email credentials', ({ target, sender, token }) => {
    const settings = readAlchemyEnv({ env: emailEnv, target })
    const { backendEnv, publicEnv } = alchemyBindings({ settings, outputs })

    expect({
      sender: backendEnv.EMAIL_FROM,
      token: Redacted.value(backendEnv.CLOUDFLARE_API_TOKEN),
    }).toStrictEqual({ sender, token })
    expect(inspect(settings)).not.toContain(token)
    expect(Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(backendEnv)).not.toContain(
      token,
    )
    expect(publicEnv(urls)).toStrictEqual({
      VITE_SITE_URL: outputs.origin,
      VITE_CONVEX_URL: urls.convexUrl,
      VITE_CONVEX_SITE_URL: urls.convexSiteUrl,
    })
  })

  it('requires credentials from the active preview mode alone', () => {
    expect(() => readAlchemyEnv({ env: rehearsalEmailEnv, target: preview })).toThrow(
      'AFFECT_PREVIEW_EMAIL_FROM',
    )
    expect(() => readAlchemyEnv({ env: previewEmailEnv, target: rehearsal })).toThrow(
      'AFFECT_REHEARSAL_EMAIL_FROM',
    )
    expect(() =>
      readAlchemyEnv({
        env: { ...emailEnv, AFFECT_PREVIEW_EMAIL_TOKEN: undefined },
        target: preview,
      }),
    ).toThrow('AFFECT_PREVIEW_EMAIL_TOKEN')
    expect(() =>
      readAlchemyEnv({
        env: { ...emailEnv, AFFECT_REHEARSAL_EMAIL_TOKEN: undefined },
        target: rehearsal,
      }),
    ).toThrow('AFFECT_REHEARSAL_EMAIL_TOKEN')
    expect(() =>
      readAlchemyEnv({ env: emailEnv, target: { ...production, rehearsal: true } }),
    ).toThrow('A rehearsal requires a preview target.')
  })

  it.each([
    { field: 'AFFECT_PREVIEW_EMAIL_FROM', value: 'fixture-name <auth@example.test>' },
    {
      field: 'AFFECT_REHEARSAL_EMAIL_FROM',
      value: 'fixture-name@example..test',
      target: rehearsal,
    },
    { field: 'AFFECT_PREVIEW_EMAIL_TOKEN', value: '   ' },
    { field: 'AFFECT_REHEARSAL_EMAIL_TOKEN', value: 'fixture-token\r\n', target: rehearsal },
    { field: 'AFFECT_EMAIL_FROM_NAME', value: 'fixture-name\u2028' },
  ])('rejects invalid $field with a value-free error', ({ field, value, target = preview }) => {
    expect(() => readAlchemyEnv({ env: { ...emailEnv, [field]: value }, target })).toThrow(
      new RegExp(`^${field} must be [^.]+\\.$`, 'u'),
    )
  })

  it('requires the PostHog settings as a pair', () => {
    expect(() =>
      readAlchemyEnv({
        env: { AFFECT_POSTHOG_HOST: 'https://events.example.test' },
        target: production,
      }),
    ).toThrow('Set both AFFECT_POSTHOG_HOST and AFFECT_POSTHOG_KEY, or omit both.')
    expect(() =>
      readAlchemyEnv({ env: { AFFECT_POSTHOG_KEY: 'fixture-key' }, target: production }),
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
        target: production,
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
        target: production,
      }),
    ).toThrow(
      /^AFFECT_POSTHOG_KEY must be a nonblank PostHog project key without control characters\.$/u,
    )
  })
})

describe('Alchemy application bindings', () => {
  it('omits optional settings and binds an empty redacted analytics token by default', () => {
    const settings = readAlchemyEnv({ env: {}, target: production })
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
    const settings = readAlchemyEnv({ env: emailEnv, target: production })

    expect(() => alchemyBindings({ settings, outputs: { ...outputs, email: undefined } })).toThrow(
      'Production requires generated email bindings.',
    )
  })

  it('copies only allowlisted settings to Vite, even with ambient credentials', () => {
    const settings = readAlchemyEnv({
      env: {
        ...emailEnv,
        AFFECT_EMAIL_FROM_NAME: '  Affect Team  ',
        AFFECT_POSTHOG_HOST: 'https://Events.example.test:443/',
        AFFECT_POSTHOG_KEY: '  fixture-public-key  ',
        CLOUDFLARE_API_TOKEN: 'fixture-provider-token',
        PREVIEW_INBOX_SECRET: 'fixture-inbox-secret',
        VITE_UNRELATED: 'fixture-unrelated',
        VITE_CONVEX_URL: 'https://wrong.example.test',
      },
      target: preview,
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
      settings: readAlchemyEnv({ env: {}, target: production }),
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
