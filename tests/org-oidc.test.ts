import { Schema, String } from 'effect'
import { CompactSign, generateKeyPair, SignJWT } from 'jose'
import type { JWTVerifyGetKey } from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { receiveGitHubOidcWake } from '../scripts/org-oidc'

const identity = { owner: 'example-org', ownerId: '42' }
const issuer = 'https://token.actions.githubusercontent.com'
const audience = 'affect-deploy:42'
const ref = 'refs/heads/main'
const repository = 'example-org/Example.App'
const workflowRef = `${repository}/.github/workflows/deploy-notify.yml@${ref}`
const now = 1_796_688_000

const configuration = {
  iss: issuer,
  aud: audience,
  iat: now - 5,
  nbf: now - 10,
  exp: now + 295,
  repository,
  repository_id: '101',
  repository_owner: identity.owner,
  repository_owner_id: identity.ownerId,
  repository_visibility: 'private',
  event_name: 'workflow_run',
  ref,
  workflow_ref: workflowRef,
}

type ClaimOverrides = Record<string, string | number | string[] | undefined>

const signingKeys = generateKeyPair('RS256')
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const verifyKey = async () => {
  const keys = await signingKeys

  return keys.publicKey
}

const sign = async (override: ClaimOverrides = {}) => {
  const keys = await signingKeys
  const payload = new TextEncoder().encode(encodeJson({ ...configuration, ...override }))

  return await new CompactSign(payload)
    .setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
    .sign(keys.privateKey)
}

const request = (token: string) =>
  new Request('https://relay.example.test/github', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  })

describe('GitHub OIDC wake verifier', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(now * 1000)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('returns only the repository identity from a signed GitHub workflow token', async () => {
    const token = await sign({ run_id: '1234', jti: 'signed-fixture' })

    const event = new Request('https://relay.example.test/github', {
      method: 'POST',
      headers: { Authorization: `bearer ${token}` },
      body: '{"repository":"example-org/wrong-repository","repositoryId":999}',
    })

    await expect(receiveGitHubOidcWake(event, identity, verifyKey)).resolves.toStrictEqual({
      repository,
      repositoryId: 101,
    })
  })

  it.each([
    { name: 'a different issuer', claims: { iss: 'https://issuer.example.test' } },
    { name: 'a different audience', claims: { aud: 'affect-deploy:43' } },
    { name: 'multiple audiences', claims: { aud: [audience, 'another-service'] } },
    { name: 'a different owner ID', claims: { repository_owner_id: '43' } },
    { name: 'a numeric JSON owner ID', claims: { repository_owner_id: 42 } },
    { name: 'a different owner name', claims: { repository_owner: 'Other-Org' } },
    {
      name: 'a different repository namespace',
      claims: {
        repository: 'other-org/Example.App',
        workflow_ref: `other-org/Example.App/.github/workflows/deploy-notify.yml@${ref}`,
      },
    },
    { name: 'an invalid repository name', claims: { repository: 'example-org/..' } },
    { name: 'a missing repository ID', claims: { repository_id: undefined } },
    { name: 'a nondecimal repository ID', claims: { repository_id: '1e3' } },
    { name: 'a zero repository ID', claims: { repository_id: '0' } },
    { name: 'an overflowing repository ID', claims: { repository_id: '9007199254740993' } },
    { name: 'a public repository', claims: { repository_visibility: 'public' } },
    { name: 'an internal repository', claims: { repository_visibility: 'internal' } },
    { name: 'a push event', claims: { event_name: 'push' } },
    { name: 'a different branch', claims: { ref: 'refs/heads/dev' } },
    { name: 'a missing workflow ref', claims: { workflow_ref: undefined } },
    {
      name: 'a different workflow',
      claims: { workflow_ref: `${repository}/.github/workflows/build.yml@${ref}` },
    },
    {
      name: 'a workflow with a different repository',
      claims: { workflow_ref: `example-org/other/.github/workflows/deploy-notify.yml@${ref}` },
    },
    {
      name: 'a workflow with a different branch',
      claims: { workflow_ref: `${repository}/.github/workflows/deploy-notify.yml@refs/heads/dev` },
    },
    { name: 'an expired token', claims: { iat: now - 10, exp: now - 1 } },
    { name: 'a token with no expiration', claims: { exp: undefined } },
    { name: 'a token with no issue time', claims: { iat: undefined } },
    { name: 'a token issued in the future', claims: { iat: now + 1 } },
    { name: 'a token before its valid time', claims: { nbf: now + 1 } },
    { name: 'a token with an excessive lifetime', claims: { exp: now + 296 } },
  ] satisfies { name: string; claims: ClaimOverrides }[])(
    'rejects a correctly signed token with $name',
    async ({ claims }) => {
      const token = await sign(claims)

      await expect(
        receiveGitHubOidcWake(request(token), identity, verifyKey),
      ).resolves.toBeUndefined()
    },
  )

  it('rejects a token signed with an untrusted RSA key', async () => {
    const { privateKey } = await generateKeyPair('RS256')

    const token = await new SignJWT(configuration)
      .setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
      .sign(privateKey)

    await expect(
      receiveGitHubOidcWake(request(token), identity, verifyKey),
    ).resolves.toBeUndefined()
  })

  it('rejects a signature using another algorithm before resolving keys', async () => {
    const hmacKey = new Uint8Array(32).fill(12)

    const token = await new SignJWT(configuration)
      .setProtectedHeader({ alg: 'HS256' })
      .sign(hmacKey)

    const key = vi.fn<JWTVerifyGetKey>(() => hmacKey)

    await expect(receiveGitHubOidcWake(request(token), identity, key)).resolves.toBeUndefined()
    expect(key).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'an incorrect route', path: '/elsewhere', method: 'POST' },
    { name: 'a query string', path: '/github?x=1', method: 'POST' },
    { name: 'an incorrect method', path: '/github', method: 'GET' },
  ])('rejects $name even with a valid token', async ({ path, method }) => {
    const token = await sign()
    const key = vi.fn<JWTVerifyGetKey>(verifyKey)

    const event = new Request(`https://relay.example.test${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}` },
    })

    await expect(receiveGitHubOidcWake(event, identity, key)).resolves.toBeUndefined()
    expect(key).not.toHaveBeenCalled()
  })

  it('rejects an oversized signed token before resolving keys', async () => {
    const token = await sign({ padding: String.repeat(8192)('a') })
    const key = vi.fn<JWTVerifyGetKey>(verifyKey)

    await expect(receiveGitHubOidcWake(request(token), identity, key)).resolves.toBeUndefined()
    expect(key).not.toHaveBeenCalled()
  })

  it.each([
    ['a missing authorization header', {}],
    ['a non-bearer header', { Authorization: 'Basic a.b.c' }],
    ['a malformed compact token', { Authorization: 'Bearer a.b' }],
    ['multiple credentials', { Authorization: 'Bearer a.b.c, a.b.c' }],
  ])('rejects %s before resolving keys', async (_name, headers) => {
    const key = vi.fn<JWTVerifyGetKey>(verifyKey)

    const event = new Request('https://relay.example.test/github', { method: 'POST', headers })

    await expect(receiveGitHubOidcWake(event, identity, key)).resolves.toBeUndefined()
    expect(key).not.toHaveBeenCalled()
  })

  it('returns no error details if key resolution fails', async () => {
    const token = await sign()
    const unavailableKey = vi.fn<JWTVerifyGetKey>().mockRejectedValue(new Error('upstream details'))

    await expect(
      receiveGitHubOidcWake(request(token), identity, unavailableKey),
    ).resolves.toBeUndefined()
    expect(unavailableKey).toHaveBeenCalledOnce()
  })
})
