import { redirect } from '@tanstack/react-router'
import { createIsomorphicFn, createServerFn } from '@tanstack/react-start'
import { setResponseHeaders } from '@tanstack/react-start/server'
import { createConvexRouteQuery } from 'convex-route-query'
import { ConvexHttpClient } from 'convex/browser'
import type { FunctionReturnType } from 'convex/server'
import { DateTime } from 'effect'

import { env } from '#/env'
import { api } from '@convex/_generated/api'

import type { RouterContext } from '../router'
import { privateHeaders } from './private-headers'
import { readDocumentViewer, readViewer } from './server.server'

export type NavigationIdentity = 'anonymous' | 'member' | 'admin' | 'unavailable'

export const viewerQuery = createConvexRouteQuery(api.auth.currentUser)

export const fetchViewer = createServerFn({ method: 'GET' }).handler(async () => {
  setResponseHeaders(new Headers(privateHeaders))

  const viewer = await readViewer(new ConvexHttpClient(env.VITE_CONVEX_URL, { logger: false }))

  return viewer === null ? null : { id: viewer.id, isAdmin: viewer.isAdmin }
})

export const loadInitialNavigation = createIsomorphicFn().server(async (context: RouterContext) => {
  try {
    const viewer = await readDocumentViewer(context)

    if (viewer === null) {
      context.navigation.initial = 'anonymous'
    } else {
      context.navigation.initial = viewer.isAdmin ? 'admin' : 'member'
    }
  } catch {
    // Public content stays available. A protected route guard observes the same failure.
    context.navigation.initial = 'unavailable'
  }
})

export const liveRouteViewer = ({
  privateViewer,
  convexQueryClient,
  queryClient,
}: RouterContext) => {
  const { live } = privateViewer

  if (live === null || live === 'unavailable') {
    return live
  }

  const transport = convexQueryClient.convexClient.connectionState()

  const viewer = queryClient.getQueryState<FunctionReturnType<typeof api.auth.currentUser>>(
    viewerQuery.options().queryKey,
  )

  if (
    transport.isWebSocketConnected &&
    transport.connectionCount === live.connectionCount &&
    live.expiresAt > DateTime.nowUnsafe().epochMilliseconds &&
    viewer?.status === 'success' &&
    viewer.fetchStatus === 'idle' &&
    !viewer.isInvalidated &&
    viewer.data?.id === live.id
  ) {
    if (viewer.data.isAdmin && !live.isAdmin) {
      return 'unavailable'
    }

    return { id: viewer.data.id, isAdmin: viewer.data.isAdmin }
  }

  return 'unavailable'
}

export const routeViewer = createIsomorphicFn()
  .server(async (context: RouterContext, _href: string) => {
    setResponseHeaders(new Headers(privateHeaders))

    const viewer = await readDocumentViewer(context)

    if (viewer !== null) {
      context.privateViewer.id = viewer.id
    }

    return viewer
  })
  .client(async (context: RouterContext, href: string) => {
    const { privateViewer } = context
    const live = liveRouteViewer(context)
    const viewer = live === 'unavailable' ? await fetchViewer() : live

    // A live viewer update can arrive before the other private query results.
    if (privateViewer.id !== null && privateViewer.id !== viewer?.id) {
      redirect({ href, reloadDocument: true, throw: true })
    }

    if (viewer !== null) {
      privateViewer.id = viewer.id
    }

    return viewer
  })
