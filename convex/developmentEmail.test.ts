import { Schema, String } from 'effect'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { appName } from '../app-config'
import {
  cloudflareFetch,
  cloudflareSuccess,
  email,
  request,
  requestVerificationOTP,
  setup,
  signIn,
} from '../tests/auth'
import { components, internal } from './_generated/api'
import { createAuth } from './auth'
import { send } from './developmentEmail'

const cloudUrl = 'https://dev-fixture.convex.cloud'
const origin = 'http://localhost:3000'
const action = internal.developmentEmail.send
const args = { cloudUrl, email, origin }
const signInOtpPath = '/email-otp/send-verification-otp'
const deniedEmail = 'other@example.com'
const inboxSecret = 'synthetic-preview-secret-of-at-least-32-characters'

const postAuth = (
  t: ReturnType<typeof setup>,
  path: string,
  body: Readonly<Record<string, string | readonly string[] | undefined>>,
) =>
  t.fetch(`/api/auth${path}`, {
    ...request(),
    body: Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(body),
  })

const expectNoOtp = async (t: ReturnType<typeof setup>) => {
  const verification: unknown = await t.run((ctx) =>
    ctx.runQuery(components.betterAuth.adapter.findOne, {
      model: 'verification',
      where: [],
    }),
  )

  expect(verification).toBeNull()
}

const Captured = Schema.Struct({
  email: Schema.Struct({
    code: Schema.String,
    subject: Schema.String,
    text: Schema.String,
    to: Schema.String,
  }),
  status: Schema.Literal('captured'),
})

describe('private development email bridge', () => {
  beforeEach(() => {
    vi.stubEnv('PREVIEW_EMAIL_ALLOWED_RECIPIENTS', undefined)
    vi.stubEnv('PREVIEW_EMAIL_DELIVERY_DISABLED', undefined)
    vi.stubEnv('PREVIEW_INBOX_SECRET', undefined)
    vi.stubEnv('PREVIEW_INBOX_CLOUD_URL', undefined)
    vi.stubEnv('CONVEX_CLOUD_URL', cloudUrl)
    vi.stubEnv('SITE_URL', origin)
    vi.stubEnv('TRUSTED_ORIGINS', origin)
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', '0123456789abcdef0123456789abcdef')
  })

  it('rejects OTP requests through Better Auth dispatch before issuing a code', async () => {
    vi.stubEnv('PREVIEW_EMAIL_DELIVERY_DISABLED', 'true')
    const t = setup()

    await expect(
      t.run((ctx) => createAuth(ctx).api.sendVerificationOTP({ body: { email, type: 'sign-in' } })),
    ).rejects.toMatchObject({ message: 'Could not send sign-in code.', statusCode: 503 })

    const verification: unknown = await t.run((ctx) =>
      ctx.runQuery(components.betterAuth.adapter.findOne, {
        model: 'verification',
        where: [{ field: 'identifier', value: `sign-in-otp-${email}` }],
      }),
    )

    expect(verification).toBeNull()
    expect(cloudflareFetch).not.toHaveBeenCalled()
  })

  it.each([
    ['/email-otp/send-verification-otp', { email, type: 'sign-in' }],
    ['/email-otp/request-password-reset', { email }],
    ['/forget-password/email-otp', { email }],
    ['/email-otp/request-email-change', { newEmail: email }],
  ] as const)('rejects a direct backend request to %s without delivery', async (path, body) => {
    vi.stubEnv('PREVIEW_EMAIL_DELIVERY_DISABLED', 'true')
    const t = setup()

    const response = await t.fetch(`/api/auth${path}`, {
      ...request(),
      body: Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(body),
    })

    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toMatchObject({
      message: 'Could not send sign-in code.',
    })
    expect(cloudflareFetch).not.toHaveBeenCalled()
  })

  it('delivers ordinary OTPs to exactly the normalized allowlisted recipients', async () => {
    const secondEmail = 'otp-test+second@example.com'
    vi.stubEnv('PREVIEW_INBOX_SECRET', inboxSecret)
    vi.stubEnv('PREVIEW_INBOX_CLOUD_URL', cloudUrl)
    vi.stubEnv('PREVIEW_EMAIL_ALLOWED_RECIPIENTS', `${String.toUpperCase(email)}, ${secondEmail}`)
    const t = setup()

    const first = await signIn(t, String.toUpperCase(email))
    cloudflareFetch.mockResolvedValueOnce(
      Response.json(cloudflareSuccess('delivered', secondEmail)),
    )
    const second = await signIn(t, secondEmail)

    expect(first.delivery.payload.to).toBe(email)
    expect(first.body.user.email).toBe(email)
    expect(second.delivery.payload.to).toBe(secondEmail)
    expect(second.body.user.email).toBe(secondEmail)
    expect(cloudflareFetch).toHaveBeenCalledTimes(2)
  })

  it.each([
    { email: deniedEmail, type: 'sign-in' },
    { email: ` ${email}`, type: 'sign-in' },
    { email: `${email},${deniedEmail}`, type: 'sign-in' },
    { email: `Test <${email}>`, type: 'sign-in' },
    { email: [email, deniedEmail], type: 'sign-in' },
    { type: 'sign-in' },
    { email, type: 'email-verification' },
    { email, type: 'forget-password' },
    { email, type: 'change-email' },
  ])('rejects an ineligible sign-in OTP payload before issuance', async (body) => {
    vi.stubEnv('PREVIEW_EMAIL_ALLOWED_RECIPIENTS', email)
    const t = setup()
    const response = await postAuth(t, signInOtpPath, body)

    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toMatchObject({
      message: 'Could not send sign-in code.',
    })
    await expectNoOtp(t)
    expect(cloudflareFetch).not.toHaveBeenCalled()
  })

  it.each([
    ['/email-otp/request-password-reset', { email }],
    ['/forget-password/email-otp', { email }],
    ['/email-otp/reset-password', { email, otp: '123456', password: 'newPassword' }],
    ['/email-otp/check-verification-otp', { email, otp: '123456', type: 'sign-in' }],
    ['/email-otp/verify-email', { email, otp: '123456' }],
    ['/email-otp/request-email-change', { newEmail: email }],
    ['/email-otp/change-email', { newEmail: email, otp: '123456' }],
    ['/request-password-reset', { email }],
    ['/reset-password', { newPassword: 'newPassword', token: 'test' }],
    ['/send-verification-email', { email }],
    ['/change-email', { newEmail: email }],
    ['/sign-in/email-otp', { email: deniedEmail, otp: '123456' }],
  ] as const)(
    'rejects a blocked direct backend request to %s in restricted mode',
    async (path, body) => {
      vi.stubEnv('PREVIEW_EMAIL_ALLOWED_RECIPIENTS', email)
      const t = setup()
      const response = await postAuth(t, path, body)

      expect(response.status).toBe(503)
      await expect(response.json()).resolves.toMatchObject({
        message: 'Could not send sign-in code.',
      })
      await expectNoOtp(t)
      expect(cloudflareFetch).not.toHaveBeenCalled()
    },
  )

  it.each(['/verify-email?token=synthetic', '/reset-password/synthetic'])(
    'rejects a blocked direct backend navigation to %s in restricted mode',
    async (path) => {
      vi.stubEnv('PREVIEW_EMAIL_ALLOWED_RECIPIENTS', email)
      const t = setup()
      const response = await t.fetch(`/api/auth${path}`)

      expect(response.status).toBe(503)
      await expect(response.json()).resolves.toMatchObject({
        message: 'Could not send sign-in code.',
      })
      await expectNoOtp(t)
      expect(cloudflareFetch).not.toHaveBeenCalled()
    },
  )

  it.each(['', '   ', `${email},`, `${email},*@example.com`, `${email}\r\n`] as const)(
    'fails closed for a malformed allowlist (%j)',
    async (allowed) => {
      vi.stubEnv('PREVIEW_EMAIL_ALLOWED_RECIPIENTS', allowed)
      const t = setup()

      await expect(requestVerificationOTP(t)).resolves.toHaveProperty('status', 503)
      await expectNoOtp(t)
      expect(cloudflareFetch).not.toHaveBeenCalled()
    },
  )

  it('gives the delivery disable flag precedence over an allowed recipient', async () => {
    vi.stubEnv('PREVIEW_EMAIL_ALLOWED_RECIPIENTS', email)
    vi.stubEnv('PREVIEW_EMAIL_DELIVERY_DISABLED', 'false')
    const t = setup()

    await expect(requestVerificationOTP(t)).resolves.toHaveProperty('status', 503)
    await expectNoOtp(t)
    expect(cloudflareFetch).not.toHaveBeenCalled()
  })

  it.each([
    ['PREVIEW_EMAIL_DELIVERY_DISABLED', 'true'],
    ['PREVIEW_EMAIL_ALLOWED_RECIPIENTS', email],
    ['PREVIEW_EMAIL_ALLOWED_RECIPIENTS', ''],
  ] as const)(
    'hides the bound preview inbox and internal capture with %s=%j',
    async (name, value) => {
      const preview = 'https://preview.example.test'
      const secret = 'synthetic-preview-secret-of-at-least-32-characters'
      vi.stubEnv(name, value)
      vi.stubEnv('PREVIEW_INBOX_SECRET', secret)
      vi.stubEnv('PREVIEW_INBOX_CLOUD_URL', cloudUrl)
      vi.stubEnv('SITE_URL', preview)
      vi.stubEnv('TRUSTED_ORIGINS', preview)
      const t = setup()

      const response = await t.fetch('/affect-preview/email', {
        body: Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))({ email, origin: preview }),
        method: 'POST',
        headers: { authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      })

      expect(response.status).toBe(404)
      await expect(response.text()).resolves.toBe('')

      vi.stubEnv('SITE_URL', origin)
      vi.stubEnv('TRUSTED_ORIGINS', origin)
      vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', undefined)
      await expect(t.action(action, args)).resolves.toStrictEqual({ status: 'unavailable' })
      await expectNoOtp(t)
      expect(cloudflareFetch).not.toHaveBeenCalled()
    },
  )

  it('only captures through the authenticated preview bridge, even with provider settings', async () => {
    const preview = 'https://preview.example.test'
    const secret = 'synthetic-preview-secret-of-at-least-32-characters'
    vi.stubEnv('SITE_URL', preview)
    vi.stubEnv('TRUSTED_ORIGINS', preview)
    const t = setup()

    const sendPreview = (token: string) =>
      t.fetch('/affect-preview/email', {
        body: Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))({ email, origin: preview }),
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      })

    const withoutCapability = await sendPreview(secret)
    expect(withoutCapability.status).toBe(404)
    vi.stubEnv('PREVIEW_INBOX_SECRET', secret)
    vi.stubEnv('PREVIEW_INBOX_CLOUD_URL', cloudUrl)
    const wrongBearer = await sendPreview('wrong')
    expect(wrongBearer.status).toBe(404)
    const response = await sendPreview(secret)
    const captured = Schema.decodeUnknownSync(Captured)(await response.json())
    expect(captured.email.to).toBe(email)
    expect(cloudflareFetch).not.toHaveBeenCalled()
  })

  it.each([undefined, 'https://other-preview.convex.cloud'])(
    'delivers ordinary mail and hides the inbox outside the bound deployment (%s)',
    async (binding) => {
      const secret = 'synthetic-preview-secret-of-at-least-32-characters'
      vi.stubEnv('PREVIEW_INBOX_SECRET', secret)
      vi.stubEnv('PREVIEW_INBOX_CLOUD_URL', binding)
      const t = setup()

      const response = await t.fetch('/affect-preview/email', {
        method: 'POST',
        headers: { authorization: `Bearer ${secret}` },
      })

      expect(response.status).toBe(404)
      const delivery = await requestVerificationOTP(t)
      expect(delivery.status).toBe(200)
      expect(cloudflareFetch).toHaveBeenCalledOnce()
    },
  )

  it('uses native verification for the captured code', async () => {
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', undefined)
    const t = setup()

    const captured = Schema.decodeUnknownSync(Captured)(await t.action(action, args))

    const response = await t.fetch('/api/auth/sign-in/email-otp', {
      ...request(),
      body: Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))({
        email,
        otp: captured.email.code,
      }),
    })

    expect(send.isInternal).toBeTruthy()
    expect(captured.email).toMatchObject({
      subject: `Your ${appName} verification code`,
      to: email,
    })
    expect(captured.email.text).toContain(captured.email.code)
    expect(response.status).toBe(200)
    expect(cloudflareFetch).not.toHaveBeenCalled()
  })

  it('shares the public endpoint recipient limiter and keeps its response private', async () => {
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', undefined)
    const t = setup()
    await t.action(action, args)
    await t.action(action, args)
    const ordinary = await requestVerificationOTP(t)

    await expect(ordinary.json()).resolves.toStrictEqual({ success: true })
    await expect(t.action(action, args)).resolves.toStrictEqual({
      status: 'rateLimited',
    })
  })

  it.each([
    {
      name: 'wrong target',
      override: { cloudUrl: 'https://wrong.convex.cloud' },
      site: origin,
    },
    {
      name: 'wrong origin',
      override: { origin: 'http://other.localhost' },
      site: origin,
    },
    {
      name: 'nonlocal configured origin',
      override: { origin: 'https://prod.example' },
      site: 'https://prod.example',
    },
  ])('rejects $name', async ({ override, site }) => {
    vi.stubEnv('SITE_URL', site)
    await expect(setup().action(action, { ...args, ...override })).resolves.toStrictEqual({
      status: 'unavailable',
    })
    expect(cloudflareFetch).not.toHaveBeenCalled()
  })

  it('accepts a trusted local worktree origin independently of the canonical site', async () => {
    const worktree = 'https://feature.affect.localhost'
    vi.stubEnv('TRUSTED_ORIGINS', worktree)
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', undefined)

    await expect(setup().action(action, { ...args, origin: worktree })).resolves.toMatchObject({
      status: 'captured',
    })
    expect(cloudflareFetch).not.toHaveBeenCalled()
  })

  it('sends configured mail and reports provider rejection without a preview', async () => {
    const t = setup()
    await expect(t.action(action, args)).resolves.toStrictEqual({
      status: 'sent',
    })
    cloudflareFetch.mockResolvedValueOnce(
      new Response('synthetic provider rejection', { status: 503 }),
    )
    await expect(t.action(action, args)).resolves.toStrictEqual({
      status: 'failed',
    })
    expect(cloudflareFetch).toHaveBeenCalledTimes(2)
  })
})
