import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { env as processEnvironment, execPath } from 'node:process'
import { fileURLToPath } from 'node:url'
import { Predicate, Schema, String as EffectString } from 'effect'
import { describe, expect, it } from 'vitest'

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
  restrictedContent: /Administration|Your account|Sign in to your account|@example\.test/u.test(
    page.body,
  ),
})

const expectedRedirect = (location: string) => ({
  cache: 'private, no-store',
  location,
  restrictedContent: false,
  status: 307,
})

const navbar = (page: Awaited<ReturnType<typeof readPage>>) => {
  const [nav = ''] =
    /<nav\b[^>]*aria-label="Primary navigation"[^>]*>[\s\S]*?<\/nav>/u.exec(page.body) ?? []

  return {
    admin: /<a\b[^>]*href="\/admin"[^>]*>Admin<\/a>/u.test(nav),
    brandHref: /<a\b[^>]*href="(?<href>[^"]+)"[^>]*>Affect<\/a>/u.exec(nav)?.groups?.['href'],
    pending: EffectString.includes('Loading navigation')(nav),
    signIn: /<a\b[^>]*href="\/sign-in"[^>]*>Sign in<\/a>/u.test(nav),
    signOut: /<button\b[^>]*>Sign out<\/button>/u.test(nav),
  }
}

const anonymousNav = {
  admin: false,
  brandHref: '/',
  pending: false,
  signIn: true,
  signOut: false,
}

const memberNav = { ...anonymousNav, brandHref: '/app', signIn: false, signOut: true }
const adminNav = { ...memberNav, admin: true }
const unknownNav = { ...anonymousNav, signIn: false }

const assertPublicHtml = (page: Awaited<ReturnType<typeof readPage>>, actor?: string) => {
  expect(page.status).toBe(200)
  expect(page.cache).toBe('private, no-store')
  expect(page.body).toMatch(/<h1\b[^>]*>Affect<\/h1>/u)
  expect(page.body).not.toMatch(/fixture-not-a-jwt-|private-fixture-error|fixture-timestamp/u)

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
  nav: navbar(page),
  ownEmailInHtml: new RegExp(`<p[^>]*>${own}-ssr@example\\.test</p>`, 'u').test(page.body),
  otherEmailPresent: EffectString.includes(`${other}-ssr@example.test`)(page.body),
  tokenPresent: EffectString.includes('fixture-not-a-jwt-')(page.body),
  status: page.status,
})

const expectedAdmin = {
  cache: 'private, no-store',
  nav: adminNav,
  otherEmailPresent: false,
  ownEmailInHtml: true,
  status: 200,
  tokenPresent: false,
}

describe('Start initial response', () => {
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

      assertPublicHtml(anonymousHome)
      assertPublicHtml(memberHome, 'member:home')
      assertPublicHtml(adminHome, 'alpha:home')
      assertPublicHtml(failedHome, 'lookup-error:home')
      expect({
        admin: navbar(adminHome),
        anonymous: navbar(anonymousHome),
        failed: navbar(failedHome),
        member: navbar(memberHome),
      }).toStrictEqual({
        admin: adminNav,
        anonymous: anonymousNav,
        failed: unknownNav,
        member: memberNav,
      })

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
          content: /<h1\b[^>]*>Your account<\/h1>/u.test(app.body),
          nav: navbar(app),
          status: app.status,
        },
        beta: adminResult(beta, 'beta', 'alpha'),
        canonical: redirectResult(canonical),
        confirmed: {
          cache: confirmed.cache,
          form: /<input[^>]+name="email"/u.test(confirmed.body),
          nav: navbar(confirmed),
          status: confirmed.status,
        },
        denied: redirectResult(denied),
        failed: {
          cache: failed.cache,
          error: />Something went wrong!?<\//u.test(failed.body),
          nav: navbar(failed),
          restrictedContent: /Sign in to your account|private-fixture-error/u.test(failed.body),
          status: failed.status,
        },
        revoked: redirectResult(revoked),
        signedIn: redirectResult(signedIn),
        signedOut: redirectResult(signedOut),
      }).toStrictEqual({
        alpha: expectedAdmin,
        app: { cache: 'private, no-store', content: true, nav: memberNav, status: 200 },
        beta: expectedAdmin,
        canonical: expectedRedirect('/sign-in?returnTo=%2Fapp'),
        confirmed: { cache: 'private, no-store', form: true, nav: anonymousNav, status: 200 },
        denied: expectedRedirect('/app'),
        failed: {
          cache: 'private, no-store',
          error: true,
          nav: unknownNav,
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
