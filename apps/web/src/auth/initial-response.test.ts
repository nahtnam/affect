import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { env as processEnvironment, execPath } from 'node:process'
import { fileURLToPath } from 'node:url'
import { Predicate, Schema, String as EffectString } from 'effect'
import { describe, expect, it } from 'vitest'

import type { NavigationIdentity } from './viewer'

const host = '127.0.0.1'
const appRoot = fileURLToPath(new URL('../..', import.meta.url))

type Viewer = { email: string; id: string; isAdmin: boolean }

type Probe = 'token' | 'session' | 'viewer' | 'admin'

type FixtureReply =
  | { token: string }
  | { code: string }
  | { message: string }
  | { ts: string }
  | { status: 'error'; errorMessage: string }
  | { status: 'success'; value: Viewer | null }
  | null

const encodeReply = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const accounts = new Map<string, Viewer>([
  ['alpha', { email: 'alpha-ssr@example.test', id: 'fixture-alpha', isAdmin: true }],
  ['beta', { email: 'beta-ssr@example.test', id: 'fixture-beta', isAdmin: true }],
  ['member', { email: 'member-ssr@example.test', id: 'fixture-member', isAdmin: false }],
])

const listen = async (server: ReturnType<typeof createServer>) => {
  server.listen(0, host)
  await once(server, 'listening')

  const address = server.address()

  if (address === null || Predicate.isString(address)) {
    throw new Error('Expected a loopback fixture TCP listener.')
  }

  return address.port
}

const startBackendFixture = () => {
  const probes = new Map<string, Probe[]>()

  const recordProbe = (actor: string, probe: Probe) => {
    probes.set(actor, [...(probes.get(actor) ?? []), probe])
  }

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', `http://${host}`)

    const actor = EffectString.replace(
      'better-auth.session_token=',
      '',
    )(request.headers.cookie ?? '')

    const [account] = EffectString.split(':')(actor)

    const send = (status: number, value: FixtureReply) => {
      response.writeHead(status, { 'Content-Type': 'application/json' })

      response.end(encodeReply(value))
    }

    if (url.pathname === '/api/auth/convex/token') {
      recordProbe(actor, 'token')

      if (accounts.has(account)) {
        send(200, { token: `fixture-not-a-jwt-${actor}` })

        return
      }

      send(401, { code: 'UNAUTHORIZED' })

      return
    }

    if (url.pathname === '/api/auth/get-session') {
      recordProbe(actor, 'session')

      if (account === 'lookup-error') {
        send(500, { message: 'private-fixture-error' })

        return
      }

      send(200, null)

      return
    }

    if (url.pathname === '/api/query_ts') {
      send(200, { ts: 'fixture-timestamp' })

      return
    }

    if (url.pathname === '/api/query' || url.pathname === '/api/query_at_ts') {
      const tokenActor = EffectString.replace(
        'Bearer fixture-not-a-jwt-',
        '',
      )(request.headers.authorization ?? '')

      const [principal] = EffectString.split(':')(tokenActor)
      const isAdminQuery = url.pathname === '/api/query_at_ts'

      recordProbe(tokenActor, isAdminQuery ? 'admin' : 'viewer')

      const viewer = accounts.get(principal)

      if (isAdminQuery && viewer?.isAdmin !== true) {
        send(560, { errorMessage: 'fixture query unauthorized', status: 'error' })

        return
      }

      send(200, { status: 'success', value: viewer ?? null })

      return
    }

    send(404, null)
  })

  return { probes, server }
}

const readPage = async (origin: string, path: string, actor?: string) => {
  const headers = new Headers({ Accept: 'text/html' })

  if (actor !== undefined) {
    headers.set('Cookie', `better-auth.session_token=${actor}`)
  }

  const response = await fetch(origin + path, {
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  })

  return {
    body: await response.text(),
    cache: response.headers.get('cache-control'),
    location: response.headers.get('location'),
    status: response.status,
  }
}

const redirectResult = (page: Awaited<ReturnType<typeof readPage>>) => ({
  cache: page.cache,
  location: page.location,
  status: page.status,
  empty: page.body.length === 0,
})

const expectedRedirect = (location: string) => ({
  cache: 'private, no-store',
  location,
  empty: true,
  status: 307,
})

// Check the router's server-to-browser handoff, independent of how a page renders it.
const hydration = ({ body }: Awaited<ReturnType<typeof readPage>>) => ({
  identity: /initialNavigation:"(?<identity>[^"]+)"/u.exec(body)?.groups?.['identity'],
  viewer: /privateViewerId:(?<viewer>null|"[^"]+")/u.exec(body)?.groups?.['viewer'],
  leaked: /fixture-not-a-jwt-|private-fixture-error|fixture-timestamp/u.test(body),
})

const expectedHydration = (identity: NavigationIdentity, viewer?: string) => ({
  identity,
  viewer: viewer === undefined ? 'null' : `"fixture-${viewer}"`,
  leaked: false,
})

const assertPublicHtml = (
  page: Awaited<ReturnType<typeof readPage>>,
  identity: NavigationIdentity,
  actor?: string,
) => {
  expect(page.status).toBe(200)
  expect(page.cache).toBe('private, no-store')
  expect(hydration(page)).toStrictEqual(expectedHydration(identity))

  for (const { id, email } of accounts.values()) {
    expect(page.body).not.toContain(id)
    expect(page.body).not.toContain(email)
  }

  if (actor !== undefined) {
    expect(page.body).not.toContain(actor)
  }
}

const adminResult = (page: Awaited<ReturnType<typeof readPage>>, own: string, other: string) => ({
  cache: page.cache,
  hydration: hydration(page),
  ownEmail: EffectString.includes(`${own}-ssr@example.test`)(page.body),
  otherViewer:
    EffectString.includes(`${other}-ssr@example.test`)(page.body) ||
    EffectString.includes(`fixture-${other}`)(page.body),
  status: page.status,
})

const expectedAdmin = (actor: string) => ({
  cache: 'private, no-store',
  hydration: expectedHydration('admin', actor),
  otherViewer: false,
  ownEmail: true,
  status: 200,
})

describe.each([false, true])('Start initial response (keyless %s)', (keyless) => {
  it('authorizes the first document and isolates concurrent viewers before hydration', async () => {
    const fixture = startBackendFixture()
    const backendPort = await listen(fixture.server)
    const reservation = createServer()
    const port = await listen(reservation)
    reservation.close()

    const origin = `http://${host}:${port}`
    const backend = `http://${host}:${backendPort}`

    const { PORTLESS_URL: _portless, ...parentEnv } = processEnvironment

    const vite = spawn(execPath, ['node_modules/vite/bin/vite.js', 'dev', '--strictPort'], {
      cwd: appRoot,
      env: {
        ...parentEnv,
        AFFECT_LOCAL: keyless ? '1' : '0',
        CONVEX_DEPLOY_KEY: '',
        HOST: host,
        NODE_ENV: 'development',
        PORT: String(port),
        VITE_CONVEX_SITE_URL: backend,
        VITE_CONVEX_URL: backend,
        VITE_POSTHOG_HOST: '',
        VITE_POSTHOG_KEY: '',
        VITE_SITE_URL: origin,
      },
      stdio: 'ignore',
    })

    try {
      await expect
        .poll(
          async () => {
            try {
              const page = await readPage(origin, '/')

              return page.status
            } catch {
              return null
            }
          },
          { timeout: 12_000 },
        )
        .toBe(200)

      const [anonymousHome, memberHome, adminHome, failedHome] = await Promise.all([
        readPage(origin, '/'),
        readPage(origin, '/', 'member:home'),
        readPage(origin, '/', 'alpha:home'),
        readPage(origin, '/', 'lookup-error:home'),
      ])

      assertPublicHtml(anonymousHome, 'anonymous')
      assertPublicHtml(memberHome, 'member', 'member:home')
      assertPublicHtml(adminHome, 'admin', 'alpha:home')
      assertPublicHtml(failedHome, 'unavailable', 'lookup-error:home')

      const [signedOut, signedIn, denied, revoked, failed, alpha, beta, canonical, confirmed, app] =
        await Promise.all([
          readPage(origin, '/app?source=fixture'),
          readPage(origin, '/sign-in', 'alpha:sign-in'),
          readPage(origin, '/admin', 'member:denied'),
          readPage(origin, '/admin', 'revoked:admin'),
          readPage(origin, '/sign-in', 'lookup-error:sign-in'),
          readPage(origin, '/admin', 'alpha:admin'),
          readPage(origin, '/admin', 'beta:admin'),
          readPage(origin, '/sign-in?returnTo=//evil.example'),
          readPage(origin, '/sign-in', 'revoked:sign-in'),
          readPage(origin, '/app', 'member:app'),
        ])

      expect({
        alpha: adminResult(alpha, 'alpha', 'beta'),
        app: {
          cache: app.cache,
          hydration: hydration(app),
          status: app.status,
        },
        beta: adminResult(beta, 'beta', 'alpha'),
        canonical: redirectResult(canonical),
        confirmed: {
          cache: confirmed.cache,
          email: /<input[^>]+name="email"/u.test(confirmed.body),
          otp: /<input[^>]+name="otp"/u.test(confirmed.body),
          action: /<(?=[^>]+\bname="action")[^>]+\bvalue="(?<action>send|verify)"/u.exec(
            confirmed.body,
          )?.groups?.['action'],
          hydration: hydration(confirmed),
          status: confirmed.status,
        },
        denied: redirectResult(denied),
        failed: {
          cache: failed.cache,
          hydration: hydration(failed),
          restrictedContent: /<input[^>]+name="(?:email|otp)"|@example\.test/u.test(failed.body),
          status: failed.status,
        },
        revoked: redirectResult(revoked),
        signedIn: redirectResult(signedIn),
        signedOut: redirectResult(signedOut),
      }).toStrictEqual({
        alpha: expectedAdmin('alpha'),
        app: {
          cache: 'private, no-store',
          hydration: expectedHydration('member', 'member'),
          status: 200,
        },
        beta: expectedAdmin('beta'),
        canonical: expectedRedirect('/sign-in?returnTo=%2Fapp'),
        confirmed: {
          cache: 'private, no-store',
          email: !keyless,
          otp: keyless,
          action: keyless ? 'verify' : 'send',
          hydration: expectedHydration('anonymous'),
          status: 200,
        },
        denied: expectedRedirect('/app'),
        failed: {
          cache: 'private, no-store',
          hydration: expectedHydration('unavailable'),
          restrictedContent: false,
          status: 500,
        },
        revoked: expectedRedirect('/sign-in?returnTo=%2Fadmin'),
        signedIn: expectedRedirect('/app'),
        signedOut: expectedRedirect('/sign-in?returnTo=%2Fapp%3Fsource%3Dfixture'),
      })

      expect(fixture.probes).toStrictEqual(
        new Map<string, Probe[]>([
          ['alpha:admin', ['token', 'viewer', 'admin']],
          ['alpha:home', ['token', 'viewer']],
          ['alpha:sign-in', ['token', 'viewer']],
          ['beta:admin', ['token', 'viewer', 'admin']],
          ['lookup-error:home', ['token', 'session']],
          ['lookup-error:sign-in', ['token', 'session']],
          ['member:app', ['token', 'viewer']],
          ['member:denied', ['token', 'viewer']],
          ['member:home', ['token', 'viewer']],
          ['revoked:admin', ['token', 'session']],
          ['revoked:sign-in', ['token', 'session']],
        ]),
      )
    } finally {
      vite.kill('SIGTERM')
      fixture.server.close()
    }
  }, 30_000)
})
