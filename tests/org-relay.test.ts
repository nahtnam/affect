import { Option, Schema, String } from 'effect'
import { describe, expect, it, vi } from 'vitest'
import { openOrgEvent } from '../scripts/org-event-envelope'
import { relayOrgEvent } from '../scripts/org-relay'

const config = {
  AFFECT_DEPLOY_CONTROLLER: 'owner/affect',
  AFFECT_DEPLOY_OWNER_ID: '12',
  AFFECT_DISPATCH_TOKEN: 'github_pat_foobar_fixture_dispatch_only',
}

const hint = { repository: 'owner/quiet-app', repositoryId: 123 }
const wake = () => new Request('https://relay.example.test/github', { method: 'POST' })
const accept = () => Promise.resolve(hint)

const dispatchBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      ref: Schema.Literal('main'),
      inputs: Schema.Struct({ event: Schema.String }),
    }),
  ),
)

describe(relayOrgEvent, () => {
  it('routes an authenticated wake to trusted main without exposing the app identity', async () => {
    const dispatch = vi.fn<typeof fetch>(() => Promise.resolve(new Response(null, { status: 204 })))
    const response = await relayOrgEvent(wake(), config, dispatch, accept)

    expect(response.status).toBe(204)
    expect(dispatch).toHaveBeenCalledOnce()

    const [url, options] = dispatch.mock.calls[0] ?? []
    const body = Option.getOrThrow(dispatchBody(options?.body))

    expect(url).toBe(
      'https://api.github.com/repos/owner/affect/actions/workflows/org-deploy.yml/dispatches',
    )
    expect(options?.body).not.toMatch(/quiet-app|fixture_dispatch/u)
    await expect(
      openOrgEvent(body.inputs.event, config.AFFECT_DISPATCH_TOKEN, 'owner/affect'),
    ).resolves.toStrictEqual(hint)
  })

  it('rejects tampering with the encrypted wake or using it for a different anchor', async () => {
    const dispatch = vi.fn<typeof fetch>(() => Promise.resolve(new Response(null, { status: 204 })))

    await relayOrgEvent(wake(), config, dispatch, accept)

    const [, options] = dispatch.mock.calls[0] ?? []

    const {
      inputs: { event },
    } = Option.getOrThrow(dispatchBody(options?.body))

    const changed = `${String.startsWith('A')(event) ? 'B' : 'A'}${String.slice(1)(event)}`

    await expect(
      openOrgEvent(event, config.AFFECT_DISPATCH_TOKEN, 'owner/different'),
    ).rejects.toThrow(/operation/iu)
    await expect(
      openOrgEvent(changed, config.AFFECT_DISPATCH_TOKEN, 'owner/affect'),
    ).rejects.toThrow(/operation/iu)
  })

  it('does not dispatch for a rejected identity', async () => {
    const dispatch = vi.fn<typeof fetch>()
    const response = await relayOrgEvent(wake(), config, dispatch, () => Promise.resolve(undefined))

    expect(response.status).toBe(401)
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('returns an empty retryable failure when GitHub does not accept the dispatch', async () => {
    const dispatch = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response('private details', { status: 403 })),
    )

    const response = await relayOrgEvent(wake(), config, dispatch, accept)

    expect(response.status).toBe(502)
    await expect(response.text()).resolves.toBe('')
  })
})
