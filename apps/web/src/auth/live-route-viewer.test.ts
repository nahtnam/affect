import { ConvexQueryClient } from '@convex-dev/react-query'
import { QueryClient } from '@tanstack/react-query'
import { DateTime } from 'effect'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import type { RouterContext } from '#/router'

import type * as ViewerModule from './viewer'

let viewerModule: typeof ViewerModule

const admin = { email: 'fixture@example.test', id: 'fixture-admin', isAdmin: true }
const member = { ...admin, isAdmin: false }

const connected = {
  connectionCount: 1,
  connectionRetries: 0,
  hasEverConnected: true,
  hasInflightRequests: false,
  inflightActions: 0,
  inflightMutations: 0,
  isWebSocketConnected: true,
  timeOfOldestInflightRequest: null,
}

const fixture = () => {
  const convexQueryClient = new ConvexQueryClient('http://127.0.0.1:3210')

  const connection = vi.spyOn(convexQueryClient.convexClient, 'connectionState')

  const queryClient = new QueryClient({
    defaultOptions: { queries: { queryKeyHashFn: convexQueryClient.hashFn(), retry: false } },
  })

  const live = {
    connectionCount: connected.connectionCount,
    expiresAt: DateTime.nowUnsafe().epochMilliseconds + 60_000,
    id: admin.id,
    isAdmin: true,
  }

  const context: RouterContext = {
    convexQueryClient,
    navigation: { initial: 'admin' },
    privateViewer: {
      id: admin.id,
      live,
      setLive(session) {
        this.live = session
      },
    },
    queryClient,
  }

  const { liveRouteViewer, viewerQuery } = viewerModule
  const { queryKey } = viewerQuery.options()

  connection.mockReturnValue(connected)
  queryClient.setQueryData(queryKey, admin)

  return {
    connection,
    context,
    live,
    queryClient,
    queryKey,
    readRouteViewer: () => liveRouteViewer(context),
  }
}

describe('client route viewer', () => {
  beforeAll(async () => {
    vi.stubEnv('VITE_CONVEX_SITE_URL', 'http://127.0.0.1:3211')
    vi.stubEnv('VITE_CONVEX_URL', 'http://127.0.0.1:3210')

    try {
      viewerModule = await import('./viewer')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('uses the current role of a connected, verified principal', () => {
    const { queryClient, queryKey, readRouteViewer } = fixture()

    expect(readRouteViewer()).toStrictEqual({ id: admin.id, isAdmin: true })

    queryClient.setQueryData(queryKey, member)

    expect(readRouteViewer()).toStrictEqual({ id: member.id, isAdmin: false })
  })

  it('requires fresh identity evidence after a disconnect and reconnect', () => {
    const { connection, context, live, readRouteViewer } = fixture()

    connection.mockReturnValue({ ...connected, isWebSocketConnected: false })
    expect(readRouteViewer()).toBe('unavailable')

    connection.mockReturnValue({ ...connected, connectionCount: 2 })
    expect(readRouteViewer()).toBe('unavailable')

    context.privateViewer.setLive({ ...live, connectionCount: 2 })
    expect(readRouteViewer()).toStrictEqual({ id: admin.id, isAdmin: true })
  })

  it('rechecks when the live viewer still reports admin for a member session', () => {
    const { context, live, readRouteViewer } = fixture()

    context.privateViewer.setLive({ ...live, isAdmin: false })
    expect(readRouteViewer()).toBe('unavailable')
  })

  it('rejects expired, mismatched, or cleared identity evidence', () => {
    const { context, live, queryClient, queryKey, readRouteViewer } = fixture()

    context.privateViewer.setLive({ ...live, expiresAt: 0 })
    expect(readRouteViewer()).toBe('unavailable')

    context.privateViewer.setLive(live)
    queryClient.setQueryData(queryKey, { ...admin, id: 'fixture-other' })
    expect(readRouteViewer()).toBe('unavailable')

    queryClient.setQueryData(queryKey, null)
    expect(readRouteViewer()).toBe('unavailable')

    queryClient.setQueryData(queryKey, admin)
    context.privateViewer.setLive('unavailable')
    expect(readRouteViewer()).toBe('unavailable')
  })

  it('requires verification when the viewer query is invalidated or fails', async () => {
    const { queryClient, queryKey, readRouteViewer } = fixture()

    await queryClient.invalidateQueries({ queryKey, refetchType: 'none' })
    expect(readRouteViewer()).toBe('unavailable')

    queryClient.setQueryData(queryKey, admin)

    await expect(
      queryClient.query({
        queryKey,
        queryFn: () => Promise.reject(new Error('Fixture viewer query failure')),
      }),
    ).rejects.toThrow('Fixture viewer query failure')
    expect(queryClient.getQueryData(queryKey)).toStrictEqual(admin)
    expect(readRouteViewer()).toBe('unavailable')
  })

  it('accepts a confirmed guest without any viewer query cached', () => {
    const { context, connection, queryClient, queryKey, readRouteViewer } = fixture()

    queryClient.removeQueries({ queryKey })
    expect(readRouteViewer()).toBe('unavailable')

    context.privateViewer.setLive(null)
    connection.mockClear()

    expect(readRouteViewer()).toBeNull()
    expect(connection).not.toHaveBeenCalled()
  })
})
