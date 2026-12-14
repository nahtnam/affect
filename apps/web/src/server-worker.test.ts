import { Record } from 'effect'
import { afterEach, describe, expect, it, vi } from 'vitest'

const preview = 'https://sample-app-pr-12.my-team.workers.dev'

describe('Worker response headers', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.resetModules()
    vi.unstubAllEnvs()
  })

  it.each([
    [preview, 'text/html', 'noindex'],
    [preview, 'Text/HTML; charset=utf-8', 'noindex'],
    [preview, 'application/json', null],
    [preview, 'text/html+xml', null],
    ['https://app.example.test', 'text/html', null],
    ['https://sample-app.my-team.workers.dev', 'text/html', null],
    ['https://sample-app-pr-0.my-team.workers.dev', 'text/html', null],
    ['https://sample-app-pr-1-pr-2.my-team.workers.dev', 'text/html', null],
    ['https://sample-app-pr-1234567890.my-team.workers.dev', 'text/html', null],
    ['https://sample-app-pr-12.example.test', 'text/html', null],
    ['https://sample-app-pr-12.my-team.workers.dev.example.test', 'text/html', null],
    [undefined, 'text/html', null],
  ] as const)('applies the configured origin %s to %s', async (origin, contentType, robots) => {
    vi.stubEnv('VITE_SITE_URL', origin)
    const { default: handler } = await import('@tanstack/react-start/server-entry')
    const { default: worker } = await import('./server-worker')
    const status = contentType === 'text/html' ? 200 : 404

    vi.spyOn(handler, 'fetch').mockResolvedValueOnce(
      new Response('body', {
        status,
        headers: { 'Content-Type': contentType, 'Cache-Control': 'private, no-store' },
      }),
    )

    const response = await worker.fetch(new Request(preview))

    expect(response.headers.get('X-Robots-Tag')).toBe(robots)
    expect(Record.fromEntries(response.headers)).toMatchObject({
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'SAMEORIGIN',
      'cache-control': 'private, no-store',
    })
    expect(response.status).toBe(status)
    await expect(response.text()).resolves.toBe('body')
  })
})
