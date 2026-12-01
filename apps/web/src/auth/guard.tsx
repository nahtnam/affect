import { useLocation, useNavigate } from '@tanstack/react-router'
import { useConvexAuth } from 'convex/react'
import { useEffect } from 'react'
import type { ReactNode } from 'react'

import { Button } from '#/components/ui/button'

import { authClient, hasAdminRole } from './client'
import { safeReturnTo } from './return-to'
import { fetchViewer, viewerQuery } from './viewer'

const sessionEnded = (session: ReturnType<typeof authClient.useSession>) =>
  !session.isPending && session.error === null && session.data === null

const adminAccessLost = (
  session: ReturnType<typeof authClient.useSession>,
  authenticated: boolean,
  liveAdmin: boolean | undefined,
) => {
  if (authenticated && liveAdmin !== undefined) {
    return !liveAdmin
  }

  return (
    !session.isPending &&
    session.error === null &&
    session.data !== null &&
    !hasAdminRole(session.data.user.role)
  )
}

export const ProtectedContent = ({
  children,
  viewerId,
  requireAdmin = false,
}: {
  children: ReactNode
  viewerId: string
  requireAdmin?: boolean
}) => {
  const { isAuthenticated, isLoading } = useConvexAuth()
  const session = authClient.useSession()
  const viewer = viewerQuery.useQuery({}, { enabled: isAuthenticated })
  const location = useLocation()
  const navigate = useNavigate()

  const accountChanged =
    (session.data?.user.id !== undefined && session.data.user.id !== viewerId) ||
    (viewer.data !== null && viewer.data !== undefined && viewer.data.id !== viewerId)

  const signedOut =
    sessionEnded(session) || (isAuthenticated && viewer.data === null && !viewer.isError)

  const transportUnavailable = !isLoading && !isAuthenticated

  const adminDenied =
    requireAdmin && adminAccessLost(session, isAuthenticated, viewer.data?.isAdmin)

  useEffect(() => {
    let active = true

    const redirectToSignIn = () => {
      void navigate({
        reloadDocument: true,
        replace: true,
        search: { returnTo: safeReturnTo({ returnTo: location.href }) },
        to: '/sign-in',
      })
    }

    if (accountChanged) {
      window.location.replace(location.href)
    } else if (signedOut) {
      redirectToSignIn()
    } else if (transportUnavailable) {
      // A failed Convex token exchange does not establish that the cookie is invalid.
      const verify = async () => {
        try {
          const current = await fetchViewer()

          if (!active) {
            return
          }

          if (current === null) {
            redirectToSignIn()
          } else if (current.id !== viewerId) {
            window.location.replace(location.href)
          }
        } catch {
          // The retry state is already visible.
        }
      }

      void verify()
    } else if (adminDenied) {
      void navigate({ replace: true, to: '/app' })
    }

    return () => {
      active = false
    }
  }, [
    accountChanged,
    adminDenied,
    location.href,
    navigate,
    signedOut,
    transportUnavailable,
    viewerId,
  ])

  if (accountChanged || signedOut || (adminDenied && !transportUnavailable)) {
    return null
  }

  if (transportUnavailable || viewer.isError || session.error !== null) {
    return (
      <div
        className="mx-auto flex w-full max-w-5xl flex-1 flex-col items-start gap-4 px-6 py-16"
        role="alert"
      >
        <h1 className="text-xl font-semibold">Could not verify your session.</h1>
        <Button
          onClick={() => {
            window.location.reload()
          }}
          type="button"
        >
          Try again
        </Button>
      </div>
    )
  }

  return <div className="flex flex-1 flex-col">{children}</div>
}
