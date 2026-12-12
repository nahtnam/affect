import {
  ClientOnly,
  createRootRouteWithContext,
  HeadContent,
  Outlet,
  Scripts,
  useMatch,
} from '@tanstack/react-router'
import { lazy, Suspense, useEffect } from 'react'
import type { ReactNode } from 'react'

import { authClient, sessionDeniesAdmin } from '#/auth/client'
import { Navbar, useNavigationIdentity } from '#/auth/navigation'
import { safeReturnTo } from '#/auth/return-to'
import { loadInitialNavigation } from '#/auth/viewer'
import { RouteError } from '#/route-error'
import ConvexProvider from '#/integrations/convex/provider'
import PostHogProvider from '#/integrations/posthog/provider'
import type { RouterContext } from '#/router'

import { appName } from '../../../../app-config'
import appCss from '../styles.css?url'

const DevelopmentDevtools =
  !import.meta.env.SSR && (import.meta.env.DEV || import.meta.env.AFFECT_PREVIEW_INBOX)
    ? lazy(async () => {
        const devtools = await import('#/devtools')

        return { default: devtools.Devtools }
      })
    : null

const Page = ({ children }: { children: ReactNode }) => {
  const { navigation } = Route.useRouteContext()
  const session = authClient.useSession()
  const identity = useNavigationIdentity({ initial: navigation.initial, session })

  const adminRoute = useMatch({
    from: '/_with-admin',
    shouldThrow: false,
    select: (match) => match.status === 'success',
  })

  const signInReturnTo = useMatch({
    from: '/_without-user/sign-in/',
    shouldThrow: false,
    select: (match) => (match.status === 'success' ? safeReturnTo(match.search) : undefined),
  })

  // A nested route can finish hydration after the browser has received the session.
  const hideAdminContent = adminRoute === true && sessionDeniesAdmin(session)

  const signedIn = !session.isPending && session.error === null && session.data !== null
  const returnAfterSignIn = signedIn ? signInReturnTo : undefined
  const signInUnavailable = signInReturnTo !== undefined && session.error !== null

  const hideMain = hideAdminContent || returnAfterSignIn !== undefined

  useEffect(() => {
    if (returnAfterSignIn !== undefined) {
      // Re-enter through the server so a stale browser session cannot bounce between routes.
      window.location.replace(returnAfterSignIn)
    }
  }, [returnAfterSignIn])

  useEffect(() => {
    const hideBeforeCache = (event: PageTransitionEvent) => {
      if (event.persisted) {
        document.documentElement.style.visibility = 'hidden'
      }
    }

    const recheckAfterRestore = (event: PageTransitionEvent) => {
      if (event.persisted) {
        window.location.reload()
      }
    }

    window.addEventListener('pagehide', hideBeforeCache)
    window.addEventListener('pageshow', recheckAfterRestore)

    return () => {
      window.removeEventListener('pagehide', hideBeforeCache)
      window.removeEventListener('pageshow', recheckAfterRestore)
    }
  }, [])

  return (
    <div className="flex min-h-dvh flex-col">
      <a className="sr-only focus:not-sr-only focus:p-3" href="#main-content">
        Skip to content
      </a>
      <Navbar identity={identity} />
      <main
        className={hideMain ? 'hidden' : 'flex flex-1 flex-col'}
        hidden={hideMain}
        id="main-content"
        tabIndex={-1}
      >
        {signInUnavailable ? (
          <div className="mx-auto w-full max-w-5xl px-6 py-16" role="alert">
            <h1 className="text-xl font-semibold">Could not verify your session.</h1>
          </div>
        ) : (
          children
        )}
      </main>
    </div>
  )
}

const RootDocument = ({ children }: { children: ReactNode }) => {
  const { convexQueryClient } = Route.useRouteContext()

  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        <ConvexProvider client={convexQueryClient.convexClient}>
          <PostHogProvider>
            <Page>{children}</Page>
            {DevelopmentDevtools === null ? null : (
              <ClientOnly>
                <Suspense fallback={null}>
                  <DevelopmentDevtools />
                </Suspense>
              </ClientOnly>
            )}
          </PostHogProvider>
        </ConvexProvider>
        <Scripts />
      </body>
    </html>
  )
}

export const Route = createRootRouteWithContext<RouterContext>()({
  beforeLoad: ({ context }) => loadInitialNavigation(context),
  component: Outlet,
  errorComponent: RouteError,
  head: () => ({
    links: [{ href: appCss, rel: 'stylesheet' }],
    meta: [
      { charSet: 'utf-8' },
      { content: 'width=device-width, initial-scale=1', name: 'viewport' },
      { title: appName },
    ],
  }),
  shellComponent: RootDocument,
})
