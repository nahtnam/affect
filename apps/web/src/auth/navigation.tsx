import { Link } from '@tanstack/react-router'
import { useConvexAuth } from 'convex/react'
import { useEffect, useState } from 'react'

import { Button } from '#/components/ui/button'

import { appName } from '../../../../app-config'
import { hasAdminRole, sessionDeniesAdmin } from './client'
import type { authClient } from './client'
import { useLiveRouteViewer } from './live-route-viewer'
import { SignOut } from './sign-out'
import { viewerQuery } from './viewer'
import type { fetchViewer, NavigationIdentity } from './viewer'

type Session = ReturnType<typeof authClient.useSession>

const liveNavigation = (
  session: Session,
  auth: ReturnType<typeof useConvexAuth>,
  viewer: { data: Awaited<ReturnType<typeof fetchViewer>> | undefined; isError: boolean },
): NavigationIdentity | undefined => {
  if (session.error !== null) {
    return 'unavailable'
  }

  if (session.isPending) {
    return undefined
  }

  if (session.data === null) {
    return 'anonymous'
  }

  if (viewer.isError || (!auth.isLoading && !auth.isAuthenticated)) {
    return 'unavailable'
  }

  if (!auth.isAuthenticated || viewer.data === undefined) {
    return undefined
  }

  if (viewer.data === null) {
    return 'anonymous'
  }

  if (viewer.data.id !== session.data.user.id) {
    return 'unavailable'
  }

  return viewer.data.isAdmin && !sessionDeniesAdmin(session) ? 'admin' : 'member'
}

const pendingNavigation = (session: Session, bootstrap: NavigationIdentity | null) => {
  if (session.data === null) {
    return bootstrap
  }

  return bootstrap === 'admin' && hasAdminRole(session.data.user.role) ? 'admin' : 'member'
}

export const useNavigationIdentity = ({
  initial,
  session,
}: {
  initial: NavigationIdentity
  session: Session
}) => {
  const auth = useConvexAuth()
  const viewer = viewerQuery.useQuery({}, { enabled: auth.isAuthenticated })
  const [bootstrap, setBootstrap] = useState<NavigationIdentity | null>(initial)

  useLiveRouteViewer({ session, auth, viewer })

  const sessionNeedsRoleRefresh =
    viewer.data?.isAdmin === true &&
    viewer.data.id === session.data?.user.id &&
    auth.isAuthenticated &&
    !viewer.isError &&
    sessionDeniesAdmin(session)

  const { refetch } = session

  useEffect(() => {
    // A live promotion can arrive before the browser has refreshed its session.
    if (sessionNeedsRoleRefresh) {
      void refetch()
    }
  }, [sessionNeedsRoleRefresh, refetch])

  const live = liveNavigation(session, auth, viewer)
  const identity = live ?? pendingNavigation(session, bootstrap)

  // A later auth transition must never resurrect the first document's privileges.
  const pendingIdentity = live === 'anonymous' ? 'anonymous' : null

  if (live !== undefined && bootstrap !== pendingIdentity) {
    setBootstrap(pendingIdentity)
  }

  return identity
}

export const Navbar = ({ identity }: { identity: NavigationIdentity | null }) => {
  const hasViewer = identity === 'member' || identity === 'admin'
  let accountControl = null

  if (hasViewer) {
    accountControl = <SignOut />
  } else if (identity === 'unavailable') {
    accountControl = (
      <Button
        onClick={() => {
          window.location.reload()
        }}
        size="sm"
        variant="outline"
      >
        Retry session
      </Button>
    )
  } else if (identity === 'anonymous') {
    accountControl = (
      <Button asChild size="sm">
        <Link preload={false} to="/sign-in">
          Sign in
        </Link>
      </Button>
    )
  }

  return (
    <header className="border-border border-b">
      <nav
        aria-label="Primary navigation"
        className="mx-auto flex w-full max-w-5xl items-center justify-between gap-4 px-4 py-3 sm:px-6"
      >
        <Link
          className="text-sm font-semibold tracking-tight wrap-anywhere"
          to={hasViewer ? '/app' : '/'}
        >
          {appName}
        </Link>
        <div className="flex items-center gap-2">
          {identity === 'admin' ? (
            <Button asChild size="sm" variant="ghost">
              <Link preload={false} to="/admin">
                Admin
              </Link>
            </Button>
          ) : null}
          {accountControl}
        </div>
      </nav>
    </header>
  )
}
