import { ConvexQueryClient } from '@convex-dev/react-query'
import { QueryClient } from '@tanstack/react-query'
import { createRouter } from '@tanstack/react-router'
import { setupRouterSsrQueryIntegration } from '@tanstack/react-router-ssr-query'

import { env } from '#/env'
import type { readViewer } from '#/auth/server.server'
import type { NavigationIdentity } from '#/auth/viewer'

import { RoutePending } from './route-pending'
import { routeTree } from './routeTree.gen'

export type LiveRouteSession =
  | { id: string; expiresAt: number; connectionCount: number; isAdmin: boolean }
  | 'unavailable'
  | null

export type RouterContext = {
  convexQueryClient: ConvexQueryClient
  navigation: { initial: NavigationIdentity }
  privateViewer: {
    id: string | null
    request?: ReturnType<typeof readViewer>
    live: LiveRouteSession
    setLive: (session: LiveRouteSession) => void
  }
  queryClient: QueryClient
}

export const getRouter = () => {
  const navigation: RouterContext['navigation'] = { initial: 'unavailable' }

  const privateViewer: RouterContext['privateViewer'] = {
    id: null,
    live: 'unavailable',
    setLive(session) {
      privateViewer.live = session
    },
  }

  const convexQueryClient = new ConvexQueryClient(env.VITE_CONVEX_URL, {
    expectAuth: true,
  })

  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        queryFn: convexQueryClient.queryFn(),
        queryKeyHashFn: convexQueryClient.hashFn(),
      },
    },
  })

  convexQueryClient.connect(queryClient)

  const router = createRouter({
    context: { convexQueryClient, navigation, privateViewer, queryClient },
    dehydrate: () => ({ initialNavigation: navigation.initial, privateViewerId: privateViewer.id }),
    defaultPendingComponent: RoutePending,
    defaultPreload: 'intent',
    defaultPreloadStaleTime: 0,
    hydrate: ({ initialNavigation, privateViewerId }) => {
      navigation.initial = initialNavigation
      privateViewer.id = privateViewerId
    },
    routeTree,
    scrollRestoration: true,
  })

  setupRouterSsrQueryIntegration({
    dehydrateOptions: { shouldDehydrateQuery: (query) => query.state.status === 'success' },
    queryClient,
    router,
  })

  return router
}
