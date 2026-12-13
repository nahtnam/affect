import { Effect, Schema, String } from 'effect'
import { describe, expect, it, vi } from 'vitest'
import {
  actionsTarget,
  checkedRequest,
  findActiveZoneId,
  previewHostname,
  workerIngressIssue,
} from '../scripts/alchemy-target'

const prodAccount = String.repeat(32)('1')
const zoneId = String.repeat(32)('3')

const project = 'affect'
const stage = 'pr-123'
const domain = 'app.example.test'

const production = {
  GITHUB_REPOSITORY: `example-org/${project}`,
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
      project: 'transit-desk',
      worker: 'transit-desk',
    })
    expect(target({ ...preview, GITHUB_REPOSITORY: repository }).worker).toBe('transit-desk-pr-123')
  })

  it('matches the canonical GitHub repository casing in the checked event', () => {
    const repository = `Example-Org/${String.toUpperCase(project)}`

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

    expect(planned).toMatchObject({ repository, project })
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
    { GITHUB_REPOSITORY: 'example-org/invalid_slug' },
    { GITHUB_REPOSITORY: 'example-org/Affect-PR-12' },
    { GITHUB_REPOSITORY: `example-org/${String.repeat(41)('a')}` },
    { GITHUB_REPOSITORY_ID: '' },
    { GITHUB_REPOSITORY_ID: '9007199254740992' },
    { ALCHEMY_CLOUDFLARE_ACCOUNT_ID: 'invalid' },
    { ALCHEMY_STAGE: 'pr-0' },
  ])('rejects invalid target identity %j', (overrides) => {
    expect(() => target({ ...production, ...overrides }, domain)).toThrow('target')
  })

  it('isolates a PR stage and Access policy in the shared account and team', () => {
    expect(target(preview, domain)).toMatchObject({
      production: false,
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

describe(workerIngressIssue, () => {
  const flags = { enabled: false, previews_enabled: false }
  const prodTarget = { production: true, hostname: domain }
  const pullTarget = { production: false, hostname: `${project}-${stage}.account.workers.dev` }

  it('accepts existing intended routes', () => {
    expect(
      workerIngressIssue({
        target: prodTarget,
        workersDev: flags,
        domains: [{ hostname: domain }],
      }),
    ).toBeNull()
    expect(
      workerIngressIssue({
        target: pullTarget,
        workersDev: { ...flags, enabled: true },
        domains: [],
      }),
    ).toBeNull()
  })

  it('refuses to change a Worker hostname', () => {
    expect(
      workerIngressIssue({
        target: prodTarget,
        workersDev: flags,
        domains: [{ hostname: 'old.example.test' }],
      }),
    ).toContain('Retire the existing production hostname')
    expect(
      workerIngressIssue({
        target: prodTarget,
        workersDev: { ...flags, enabled: true },
        domains: [],
      }),
    ).toContain('Retire the existing production hostname')
  })

  it('rejects alternate version URLs for Access-protected previews', () => {
    expect(
      workerIngressIssue({
        target: pullTarget,
        workersDev: { ...flags, previews_enabled: true },
        domains: [],
      }),
    ).toContain('Disable existing alternate preview URLs')
  })
})
