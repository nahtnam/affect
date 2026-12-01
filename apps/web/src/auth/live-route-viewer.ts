import type { UseQueryResult } from '@tanstack/react-query'
import { useRouteContext } from '@tanstack/react-router'
import type { useConvexAuth } from 'convex/react'
import { DateTime, Option } from 'effect'
import { useLayoutEffect } from 'react'

import type { LiveRouteSession } from '#/router'

import { authClient, hasAdminRole } from './client'
import type { readViewer } from './server.server'

export const useLiveRouteViewer = ({
  session,
  auth,
  viewer,
}: {
  session: ReturnType<typeof authClient.useSession>
  auth: ReturnType<typeof useConvexAuth>
  viewer: UseQueryResult<Awaited<ReturnType<typeof readViewer>>>
}) => {
  const { convexQueryClient, privateViewer } = useRouteContext({ from: '__root__' })
  const viewerId = viewer.isSuccess ? viewer.data?.id : undefined

  useLayoutEffect(() => {
    const sessionAtom = authClient.$store.atoms['session']

    let live: LiveRouteSession = 'unavailable'

    if (
      sessionAtom?.get() === session &&
      !session.isPending &&
      !session.isRefetching &&
      session.error === null &&
      !auth.isLoading &&
      !auth.isRefreshing
    ) {
      if (session.data === null && !auth.isAuthenticated) {
        live = null
      } else if (
        auth.isAuthenticated &&
        viewerId !== undefined &&
        session.data?.user.id === viewerId
      ) {
        const transport = convexQueryClient.convexClient.connectionState()

        const expiry = DateTime.make(session.data.session.expiresAt)

        if (transport.isWebSocketConnected && Option.isSome(expiry)) {
          live = {
            connectionCount: transport.connectionCount,
            expiresAt: expiry.value.epochMilliseconds,
            id: viewerId,
            isAdmin: hasAdminRole(session.data.user.role),
          }
        }
      }
    }

    privateViewer.setLive(live)

    // Invalidate before a navigation can use the previous React commit's session.
    const clear = () => {
      privateViewer.setLive('unavailable')
    }

    const unsubscribe = sessionAtom?.listen(clear)

    return () => {
      unsubscribe?.()
      clear()
    }
  }, [
    auth.isAuthenticated,
    auth.isLoading,
    auth.isRefreshing,
    convexQueryClient,
    privateViewer,
    session,
    viewerId,
  ])
}
