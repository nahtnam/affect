import { Effect, Schema, String } from 'effect'
import { describe, expect, it, vi } from 'vitest'
import {
  actionsTarget,
  checkedRequest,
  findActiveZoneId,
  previewHostname,
} from '../scripts/alchemy-target'

const prodAccount = String.repeat(32)('1')
const zoneId = String.repeat(32)('3')

const slug = 'affect'
const project = 'affect-rh0'
const stage = 'pr-123'
const domain = 'app.example.test'

const production = {
  GITHUB_REPOSITORY: `example-org/${slug}`,
  GITHUB_REPOSITORY_ID: '612',
  GITHUB_REPOSITORY_OWNER: 'example-org',
  ALCHEMY_STAGE: 'prod',
  ALCHEMY_CLOUDFLARE_ACCOUNT_ID: prodAccount,
}

const preview = {
  ...production,
  ALCHEMY_STAGE: stage,
}

const target = (env: NodeJS.ProcessEnv, hostname = domain) =>
  actionsTarget({ env, domain: hostname })

describe(actionsTarget, () => {
  it('binds production to the existing GitHub repository and app hostname', () => {
    expect(target(production, domain)).toMatchObject({
      production: true,
      repository: production.GITHUB_REPOSITORY,
      repositoryId: '612',
      project,
      worker: project,
      hostname: domain,
      mailDomain: `mail.${domain}`,
    })
  })

  it.each(['', 'https://app.example.test', 'app.example.test/path', '*.example.test'])(
    'rejects production hostname %s',
    (hostname) => {
      expect(() => target(production, hostname)).toThrow('appDomain')
    },
  )

  it('names resources from the repository independently of the app display name', () => {
    const repository = 'Example-Org/Transit-Desk'
    expect(target({ ...production, GITHUB_REPOSITORY: repository })).toMatchObject({
      repository,
      project: 'transit-desk-rh0',
      worker: 'transit-desk-rh0',
    })
    expect(target({ ...preview, GITHUB_REPOSITORY: repository })).toMatchObject({
      project: 'transit-desk-rh0',
      worker: 'transit-desk-rh0-pr-123',
    })
  })

  it.each(['example-org', 'another-org'])('isolates a new repository at %s/affect', (owner) => {
    const identity = {
      GITHUB_REPOSITORY: `${owner}/affect`,
      GITHUB_REPOSITORY_OWNER: owner,
      GITHUB_REPOSITORY_ID: '613',
    }

    expect(target({ ...production, ...identity })).toMatchObject({
      project: 'affect-rh1',
      worker: 'affect-rh1',
      hostname: domain,
      mailDomain: `mail.${domain}`,
    })
    expect(target({ ...preview, ...identity })).toMatchObject({
      project: 'affect-rh1',
      worker: 'affect-rh1-pr-123',
    })
  })

  it.each([
    ['Shop_Web', 'shop-web'],
    ['shop.web', 'shop-web'],
    ['2026--demo', 'app-2026-demo'],
    ['.github', 'github'],
    ['___', 'app'],
  ])('derives a provider-safe name from %s and keeps the exact repository path', (name, prefix) => {
    const repository = `Example-Org/${name}`
    expect(target({ ...preview, GITHUB_REPOSITORY: repository })).toMatchObject({
      repository,
      project: `${prefix}-rh0`,
      worker: `${prefix}-rh0-pr-123`,
    })
  })

  it('uses the immutable ID when two GitHub names normalize identically', () => {
    expect(target({ ...production, GITHUB_REPOSITORY: 'example-org/Shop_Web' }).worker).toBe(
      'shop-web-rh0',
    )
    expect(
      target({
        ...production,
        GITHUB_REPOSITORY: 'example-org/shop.web',
        GITHUB_REPOSITORY_ID: '613',
      }).worker,
    ).toBe('shop-web-rh1')
  })

  it('reuses the project across owners and PRs while separating each Worker', () => {
    const transferred = {
      ...preview,
      GITHUB_REPOSITORY: 'another-org/affect',
      GITHUB_REPOSITORY_OWNER: 'another-org',
      ALCHEMY_STAGE: 'pr-124',
    }

    expect(target(transferred)).toMatchObject({ project, worker: `${project}-pr-124` })
    expect(target(preview)).toMatchObject({ project, worker: `${project}-pr-123` })
  })

  it('preserves the full ID and PR number at the longest accepted inputs', () => {
    const longest = String.repeat(100)('a')

    const env = {
      ...preview,
      GITHUB_REPOSITORY: `example-org/${longest}`,
      GITHUB_REPOSITORY_ID: '9007199254740991',
      ALCHEMY_STAGE: 'pr-999999999',
    }

    const name = `${String.repeat(27)('a')}-r2gosa7pa2gv`
    const planned = target(env)

    expect(planned).toMatchObject({
      project: name,
      worker: `${name}-pr-999999999`,
    })
    expect(planned.project).toHaveLength(40)
    expect(planned.worker.length).toBeLessThanOrEqual(54)
    expect(target({ ...env, ALCHEMY_STAGE: 'prod' })).toMatchObject({ project: name, worker: name })
  })

  it('keeps numeric repository IDs and PR-like repository slugs distinct from preview names', () => {
    const shop = { ...production, GITHUB_REPOSITORY: 'example-org/shop-pr-12' }
    expect(target(shop).worker).toBe('shop-pr-12-rh0')
    expect(target({ ...shop, ALCHEMY_STAGE: 'pr-12' }).worker).toBe('shop-pr-12-rh0-pr-12')

    const other = { ...production, GITHUB_REPOSITORY: 'example-org/affect-rh0-pr' }
    expect(target({ ...other, GITHUB_REPOSITORY_ID: '1371' }).worker).toBe('affect-rh0-pr-r123')
    expect(target(preview).worker).toBe('affect-rh0-pr-123')
  })

  it('gives an app named like the state store a separate Worker', () => {
    const repository = 'example-org/affect-org-state'
    expect(target({ ...production, GITHUB_REPOSITORY: repository }).worker).toBe(
      'affect-org-state-rh0',
    )
  })

  it('trims a hyphen at the slug cutoff without changing the ID', () => {
    const prefix = String.repeat(35)('a')
    const repository = `example-org/${prefix}-test`
    expect(target({ ...production, GITHUB_REPOSITORY: repository }).worker).toBe(`${prefix}-rh0`)
  })

  it('matches the canonical GitHub repository casing in the checked event', () => {
    const repository = 'Example-Org/Affect_Web'

    const env = {
      ...production,
      GITHUB_REPOSITORY: repository,
      GITHUB_REPOSITORY_OWNER: 'Example-Org',
      GITHUB_ACTIONS: 'true',
      CI: 'true',
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_SHA: String.repeat(40)('a'),
    }

    const planned = target(env)

    const event = Schema.encodeSync(Schema.fromJsonString(Schema.Json))({
      ref: env.GITHUB_REF,
      after: env.GITHUB_SHA,
      deleted: false,
      repository: {
        id: 612,
        full_name: repository,
        default_branch: 'main',
        private: true,
        fork: false,
      },
    })

    expect(planned).toMatchObject({ repository, project: 'affect-web-rh0' })
    expect(
      checkedRequest({
        target: planned,
        env,
        args: ['deploy', '--no-input', '--yes', '--env-file', '/dev/null', '--stage', 'prod'],
        event,
      }),
    ).toStrictEqual({ close: false })
  })

  it.each([
    { GITHUB_REPOSITORY: 'other/affect' },
    { GITHUB_REPOSITORY: 'example-org/affect/extra' },
    { GITHUB_REPOSITORY: 'example-org/.' },
    { GITHUB_REPOSITORY: 'example-org/..' },
    { GITHUB_REPOSITORY: 'example-org/%2e%2e' },
    { GITHUB_REPOSITORY: 'example-org/shop?path' },
    { GITHUB_REPOSITORY: 'example-org/K' },
    { GITHUB_REPOSITORY: 'bad-owner/affect', GITHUB_REPOSITORY_OWNER: 'another-owner' },
    { GITHUB_REPOSITORY: `example-org/${String.repeat(101)('a')}` },
    { GITHUB_REPOSITORY_ID: '' },
    { GITHUB_REPOSITORY_ID: '0' },
    { GITHUB_REPOSITORY_ID: '-1' },
    { GITHUB_REPOSITORY_ID: '0612' },
    { GITHUB_REPOSITORY_ID: '1.5' },
    { GITHUB_REPOSITORY_ID: '9007199254740992' },
    { ALCHEMY_CLOUDFLARE_ACCOUNT_ID: 'invalid' },
    { ALCHEMY_STAGE: 'pr-0' },
  ])('rejects invalid target identity %j', (overrides) => {
    expect(() => target({ ...production, ...overrides }, domain)).toThrow('target')
  })

  it('isolates a PR stage and Access policy in the shared account and team', () => {
    expect(target(preview, domain)).toMatchObject({
      production: false,
      project,
      worker: `${project}-${stage}`,
      previewAccess: { kind: 'cloudflare' },
    })
    expect(target({ ...preview, ALCHEMY_ACCESS_EMAILS: 'dev@example.test' }, domain)).toMatchObject(
      {
        previewAccess: { kind: 'email', emails: ['dev@example.test'] },
      },
    )
  })

  it('rejects invalid Access recipients before planning', () => {
    expect(() => target({ ...preview, ALCHEMY_ACCESS_EMAILS: '*' }, domain)).toThrow(
      'ALCHEMY_ACCESS_EMAILS',
    )
  })
})

describe(findActiveZoneId, () => {
  const secondZoneId = String.repeat(32)('4')

  const zone = (name: string, id = zoneId, accountId = prodAccount, status = 'active') => ({
    name,
    id,
    status,
    account: { id: accountId },
  })

  const requestedZone = (name: string) =>
    `zones?name=${name}&status=active&account.id=${prodAccount}&match=all`

  const response = (result: ReturnType<typeof zone>[], totalCount = result.length) => ({
    status: 200,
    body: { success: true, result, result_info: { total_count: totalCount } },
  })

  type ReadZones = (path: string) => Effect.Effect<{ status: number; body: unknown }>

  it('resolves two apps on different active zones using the same Cloudflare account', async () => {
    const zones = new Map([
      [requestedZone('example.test'), [zone('example.test')]],
      [requestedZone('second.test'), [zone('second.test', secondZoneId)]],
    ])

    const readCloudflare = vi.fn<ReadZones>((path) =>
      Effect.succeed(response(zones.get(path) ?? [])),
    )

    await expect(
      Effect.runPromise(findActiveZoneId({ domain, accountId: prodAccount, readCloudflare })),
    ).resolves.toBe(zoneId)
    await expect(
      Effect.runPromise(
        findActiveZoneId({ domain: 'other.second.test', accountId: prodAccount, readCloudflare }),
      ),
    ).resolves.toBe(secondZoneId)
    expect(readCloudflare.mock.calls.flat()).toStrictEqual([
      requestedZone(domain),
      requestedZone('example.test'),
      requestedZone('other.second.test'),
      requestedZone('second.test'),
    ])
  })

  it('uses the most specific matching active zone', async () => {
    const readCloudflare = vi.fn<ReadZones>(() => Effect.succeed(response([zone(domain)])))

    await expect(
      Effect.runPromise(findActiveZoneId({ domain, accountId: prodAccount, readCloudflare })),
    ).resolves.toBe(zoneId)
    expect(readCloudflare).toHaveBeenCalledExactlyOnceWith(requestedZone(domain))
  })

  it.each([
    response([zone(domain, zoneId, secondZoneId)]),
    response([zone('example.test')]),
    response([zone(domain, zoneId, prodAccount, 'pending')]),
    response([zone(domain)], 2),
    { status: 403, body: {} },
  ])('stops on invalid, unauthorized or ambiguous zone responses', async (observed) => {
    const readCloudflare = vi.fn<ReadZones>(() => Effect.succeed(observed))

    await expect(
      Effect.runPromise(findActiveZoneId({ domain, accountId: prodAccount, readCloudflare })),
    ).rejects.toThrow('DNS zone')
    expect(readCloudflare).toHaveBeenCalledOnce()
  })

  it('reports when the token cannot see an active matching zone', async () => {
    const emptyResponse = response([])

    await expect(
      Effect.runPromise(
        findActiveZoneId({
          domain,
          accountId: prodAccount,
          readCloudflare: () => Effect.succeed(emptyResponse),
        }),
      ),
    ).rejects.toThrow('active zone visible')
  })
})

describe(previewHostname, () => {
  const worker = `${project}-${stage}`

  it('uses the confirmed namespace for the preview hostname', () => {
    expect(
      previewHostname({
        worker,
        response: {
          status: 200,
          body: { success: true, result: { subdomain: 'preview-account' } },
        },
      }),
    ).toBe(`${worker}.preview-account.workers.dev`)
  })

  it.each(['', 'foreign.workers.dev'])('refuses invalid provider subdomain %s', (subdomain) => {
    expect(() =>
      previewHostname({
        worker,
        response: { status: 200, body: { success: true, result: { subdomain } } },
      }),
    ).toThrow('workers.dev namespace')
  })
})
