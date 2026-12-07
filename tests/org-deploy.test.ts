import { Array, Record, Schema, String } from 'effect'
import { describe, expect, it, vi } from 'vitest'
import {
  pendingOrgRepositories,
  reconcileOrgDeployments,
  scopedOrgValues,
} from '../scripts/org-deploy'
import type { OrgValueReader } from '../scripts/org-env'
import type { OrgGitHub, OrgRepositoryHint } from '../scripts/org-source'

const owner = { id: 1, login: 'owner', type: 'Organization' }
const account = String.repeat(32)('a')
const zoneId = String.repeat(32)('b')
const main = String.repeat(40)('1')
const preview = String.repeat(40)('2')
const fork = String.repeat(40)('3')
const tree = String.repeat(40)('4')
const blob = String.repeat(40)('5')

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const fixture = (domain = 'sample.example.com', declarations?: string) => {
  const repo = {
    id: 22,
    name: 'sample-app',
    full_name: 'owner/sample-app',
    owner,
    private: true,
    visibility: 'private',
    archived: false,
    fork: false,
    disabled: false,
    default_branch: 'main',
    has_issues: true,
    has_wiki: false,
    has_projects: false,
    allow_merge_commit: true,
    allow_rebase_merge: true,
    allow_squash_merge: true,
  }

  const base = `repos/${repo.full_name}`
  const permissions = `${base}/actions/permissions/workflow`
  const manifest = `${base}/contents/.affect/env.json?ref=${main}`
  const actor = { id: 14 }
  const contents = `export const appName = 'Sample app'\nexport const appDomain = '${domain}'\n`
  const size = Buffer.byteLength(contents)
  const head = { name: 'main', commit: { sha: main, commit: { tree: { sha: tree } } } }
  const pr = { number: 7, state: 'open', base: { ref: 'main', repo }, head: { sha: preview, repo } }

  const responses = new Map<string, unknown>([
    ['users/owner', owner],
    ['user', actor],
    ['orgs/owner/repos?type=private&sort=full_name&direction=asc&per_page=100&page=1', [repo]],
    [base, repo],
    [`${base}/branches/main`, head],
    [
      `${base}/git/trees/${tree}`,
      {
        sha: tree,
        truncated: false,
        tree: [{ path: 'app-config.ts', mode: '100644', type: 'blob', sha: blob, size }],
      },
    ],
    [
      `${base}/git/blobs/${blob}`,
      { sha: blob, size, encoding: 'base64', content: Buffer.from(contents).toString('base64') },
    ],
    [
      `${base}/pulls?state=open&base=main&per_page=100&page=1`,
      [pr, { ...pr, number: 8, head: { sha: fork, repo: { ...repo, id: 23 } } }],
    ],
    [`${base}/pulls/7`, pr],
    [
      permissions,
      { default_workflow_permissions: 'read', can_approve_pull_request_reviews: false },
    ],
    [`${base}/deployments?sha=${main}&environment=affect-prod&per_page=10`, []],
    [`${base}/deployments?sha=${preview}&environment=affect-pr-7&per_page=10`, []],
  ])

  for (const sha of [main, preview]) {
    responses.set(
      `${base}/actions/workflows/check.yml/runs?head_sha=${sha}&event=push&per_page=1`,
      {
        workflow_runs: [
          { head_sha: sha, event: 'push', status: 'completed', conclusion: 'success' },
        ],
      },
    )
  }

  if (declarations !== undefined) {
    const bytes = Buffer.from(declarations)

    responses.set(manifest, {
      type: 'file',
      size: bytes.length,
      encoding: 'base64',
      content: bytes.toString('base64'),
    })
  }

  const github = vi.fn<OrgGitHub>((endpoint, method, data) => {
    if (method === 'PATCH' && endpoint === base) {
      const updated = Record.fromEntries([
        ...Record.toEntries(repo),
        ...Record.toEntries(data ?? {}),
      ])

      responses.set(base, updated)

      return Promise.resolve(updated)
    }

    if (method === 'PUT' && endpoint === permissions) {
      responses.set(permissions, data)

      return Promise.resolve(undefined)
    }

    if (method === 'POST' && endpoint === `${base}/deployments`) {
      const sha = data?.['ref']
      const environment = data?.['environment']

      if (!Schema.is(Schema.String)(sha) || !Schema.is(Schema.String)(environment)) {
        return Promise.reject(new Error('Invalid fixture deployment'))
      }

      const deployed = {
        sha,
        creator: actor,
        id: sha === main ? 15 : 16,
        payload: data?.['payload'],
      }

      responses.set(`${base}/deployments?sha=${sha}&environment=${environment}&per_page=10`, [
        deployed,
      ])

      return Promise.resolve(deployed)
    }

    if (method === 'POST' && String.endsWith('/statuses')(endpoint)) {
      responses.set(`${endpoint}?per_page=1`, [{ creator: actor, state: data?.['state'] }])

      return Promise.resolve(undefined)
    }

    if (!responses.has(endpoint)) {
      if (endpoint === manifest) {
        return Promise.reject(Object.assign(new Error('Manifest absent'), { status: 404 }))
      }

      return Promise.reject(new Error(`Unexpected GitHub fixture request: ${endpoint}`))
    }

    return Promise.resolve(responses.get(endpoint))
  })

  const cloudflare = vi.fn<Parameters<typeof reconcileOrgDeployments>[2]['cloudflare']>(
    (endpoint) => {
      switch (endpoint) {
        case `zones?name=example.com&status=active&account.id=${account}&match=all`: {
          return Promise.resolve({
            success: true,
            result: [{ name: 'example.com', id: zoneId, account: { id: account } }],
            result_info: { total_count: 1 },
          })
        }

        case `accounts/${account}/workers/subdomain`: {
          return Promise.resolve({ success: true, result: { subdomain: 'owner' } })
        }

        case `accounts/${account}/workers/domains?hostname=${domain}`: {
          return Promise.resolve({ success: true, result: [] })
        }

        case `zones/${zoneId}/dns_records?name=${domain}`: {
          return Promise.resolve({ success: true, result: [], result_info: { total_pages: 1 } })
        }

        default: {
          if (String.startsWith('zones?name=')(endpoint)) {
            return Promise.resolve({ success: true, result: [], result_info: { total_count: 0 } })
          }

          return Promise.reject(new Error(`Unexpected Cloudflare fixture request: ${endpoint}`))
        }
      }
    },
  )

  const deploy = vi.fn<Parameters<typeof reconcileOrgDeployments>[2]['deploy']>(() =>
    Promise.resolve(),
  )

  const notice = vi.fn<(message: string) => void>()

  const source = { owner: 'owner', controller: 'owner/controller', github }

  const readValues: OrgValueReader = scopedOrgValues([], {})

  const settings = {
    accountId: account,
    cloudflareToken: 'fixture-cf',
    convexToken: 'fixture-convex',
    fingerprintKey: 'fixture-hmac',
    readValues,
    accessEmails: '',
  }

  const dependencies = {
    cloudflare,
    deploy,
    convex: () => Promise.resolve({ type: 'teamToken', teamId: 883 }),
    notice,
  }

  return {
    github,
    deploy,
    cloudflare,
    notice,
    settings,
    source,
    reconcile: (canStart?: () => boolean, hint?: OrgRepositoryHint) =>
      reconcileOrgDeployments(source, settings, dependencies, canStart, hint),
  }
}

describe(reconcileOrgDeployments, () => {
  it('queues a pending app once and leaves an already deployed app idle', async () => {
    const { source, reconcile, cloudflare } = fixture()

    await expect(pendingOrgRepositories(source)).resolves.toStrictEqual([
      { repository: 'owner/sample-app', repositoryId: 22 },
    ])
    expect(cloudflare).not.toHaveBeenCalled()

    await reconcile(undefined, { repository: 'owner/sample-app', repositoryId: 22 })
    await expect(pendingOrgRepositories(source)).resolves.toStrictEqual([])
  })

  it('stops a misbound event before a provider call or app build', async () => {
    const { reconcile, deploy, cloudflare } = fixture()

    await reconcile(undefined, { repository: 'owner/sample-app', repositoryId: 23 })

    expect(cloudflare).not.toHaveBeenCalled()
    expect(deploy).not.toHaveBeenCalled()
  })

  it('scopes runner secrets to the exact mapped names across repository and stage', () => {
    const read = scopedOrgValues(['APP_22_PRODUCTION_PAYMENT', 'APP_22_PREVIEW_PAYMENT'], {
      AFFECT_APP_SECRET_0: 'fixture-prod',
      AFFECT_APP_SECRET_1: 'fixture-preview',
      AFFECT_APP_SECRET_2: 'fixture-unused',
      CLOUDFLARE_API_TOKEN: 'fixture-provider',
    })

    expect(read(22, 'production', ['APP_PAYMENT'])).toStrictEqual({ APP_PAYMENT: 'fixture-prod' })
    expect(read(22, 'preview', ['APP_PAYMENT'])).toStrictEqual({ APP_PAYMENT: 'fixture-preview' })
    expect(read(23, 'production', ['APP_PAYMENT'])).toStrictEqual({ APP_PAYMENT: undefined })
    expect(read(22, 'production', ['APP_UNUSED'])).toStrictEqual({ APP_UNUSED: undefined })
  })

  it('configures a fresh repo and deploys its checked main push and same-repo PR', async () => {
    const { reconcile, deploy, github } = fixture()

    await reconcile()

    const [production, pull] = deploy.mock.calls

    const productionTarget = {
      repository: 'owner/sample-app',
      repositoryId: 22,
      stage: 'prod',
      sha: main,
      mainSha: main,
      project: 'sample-app',
      domain: 'sample.example.com',
    }

    expect([production?.[0], pull?.[0]]).toStrictEqual([
      productionTarget,
      { ...productionTarget, stage: 'pr-7', sha: preview },
    ])

    const stageSettings = {
      AFFECT_CLOUDFLARE_ZONE: 'example.com',
      AFFECT_CLOUDFLARE_ZONE_ID: zoneId,
      AFFECT_CONVEX_TEAM_ID: '883',
      CLOUDFLARE_ACCOUNT_ID: account,
      AFFECT_WORKERS_SUBDOMAIN: 'owner',
      AFFECT_GITHUB_OWNER: 'owner',
      AFFECT_PRODUCTION_HOST: 'custom',
      AFFECT_PREVIEW_HOST: 'workers.dev',
      AFFECT_PREVIEW_ACCESS: 'cloudflare',
    }

    expect([production?.[1], pull?.[1]]).toStrictEqual([stageSettings, stageSettings])
    expect(github).toHaveBeenCalledWith('repos/owner/sample-app/deployments/16/statuses', 'POST', {
      state: 'success',
      environment_url: 'https://sample-app-pr-7.owner.workers.dev',
      auto_inactive: false,
    })

    await reconcile()
    expect(deploy).toHaveBeenCalledTimes(2)

    const settingsWrites = Array.filter<Parameters<OrgGitHub>>(
      ([, method]) => method === 'PATCH' || method === 'PUT',
    )(github.mock.calls)

    expect(settingsWrites).toStrictEqual([
      [
        'repos/owner/sample-app',
        'PATCH',
        {
          allow_merge_commit: false,
          allow_rebase_merge: false,
          allow_squash_merge: true,
          has_issues: false,
          has_projects: false,
          has_wiki: false,
        },
      ],
      [
        'repos/owner/sample-app/actions/permissions/workflow',
        'PUT',
        { default_workflow_permissions: 'read', can_approve_pull_request_reviews: true },
      ],
    ])
  })

  it('keeps a scheduled repeat idle when both checked heads already deployed', async () => {
    const { reconcile, cloudflare } = fixture()

    await reconcile()
    cloudflare.mockClear()

    await reconcile()

    expect(cloudflare).not.toHaveBeenCalled()
  })

  it('reconciles a rotated production value at the same SHA without reaching the preview', async () => {
    const { reconcile, deploy, settings, github } = fixture(
      'sample.example.com',
      '{"APP_PAYMENT":{"stages":["production"],"consumers":["convex","worker"]}}',
    )

    settings.readValues = scopedOrgValues(['APP_22_PRODUCTION_PAYMENT'], {
      AFFECT_APP_SECRET_0: 'fixture-first',
    })
    await reconcile()
    deploy.mockClear()

    settings.readValues = scopedOrgValues(['APP_22_PRODUCTION_PAYMENT'], {
      AFFECT_APP_SECRET_0: 'fixture-next',
      AFFECT_APP_SECRET_1: 'undeclared',
    })
    await reconcile()

    const [target, stageEnv, bindings] = deploy.mock.calls[0] ?? []

    const receipts = Array.filter<Parameters<OrgGitHub>>(([, method]) => method === 'POST')(
      github.mock.calls,
    )

    expect({ target, stageEnv: stageEnv?.['APP_PAYMENT'], bindings }).toMatchObject({
      target: { sha: main, stage: 'prod' },
      stageEnv: undefined,
      bindings: {
        convex: { APP_PAYMENT: 'fixture-next' },
        worker: { APP_PAYMENT: 'fixture-next' },
      },
    })
    expect(encodeJson(receipts)).not.toMatch(/fixture-(?:first|next)/u)

    await reconcile()
    expect(deploy).toHaveBeenCalledOnce()
  })

  it('refuses to apply a stage with a missing declared value', async () => {
    const { reconcile, deploy, cloudflare, notice } = fixture(
      'sample.example.com',
      '{"APP_PAYMENT":{"stages":["production","preview"],"consumers":["convex"]}}',
    )

    await expect(reconcile()).rejects.toThrow('2 deployment(s) need attention')
    expect(deploy).not.toHaveBeenCalled()
    expect(cloudflare).not.toHaveBeenCalled()
    expect(notice.mock.calls).toStrictEqual([
      [
        `Failed owner/sample-app prod ${main}. Set the APP_22_PRODUCTION_PAYMENT Actions secret in the deploy repository.`,
      ],
      [
        `Failed owner/sample-app pr-7 ${preview}. Set the APP_22_PREVIEW_PAYMENT Actions secret in the deploy repository.`,
      ],
    ])
  })

  it('routes the controller PIN allowlist only to the preview Access policy', async () => {
    const { reconcile, deploy, settings } = fixture()

    settings.accessEmails = 'preview@example.test'
    await reconcile()

    const [production, previewDeploy] = deploy.mock.calls

    expect(production?.[1]).not.toHaveProperty('AFFECT_PREVIEW_EMAILS')
    expect(previewDeploy?.[1]).toMatchObject({
      AFFECT_PREVIEW_ACCESS: 'email',
      AFFECT_PREVIEW_EMAILS: 'preview@example.test',
    })
    expect(previewDeploy?.[1]).not.toHaveProperty('AFFECT_PREVIEW_EMAIL_TOKEN')
  })

  it('waits for the next run when the controller is too close to its time limit', async () => {
    const { reconcile, deploy, cloudflare } = fixture()

    await reconcile(() => false)

    expect(deploy).not.toHaveBeenCalled()
    expect(cloudflare).not.toHaveBeenCalled()
  })

  it('picks up an unfinished preview after an earlier run reached its start deadline', async () => {
    const { reconcile, deploy, source } = fixture()
    const app = { repository: 'owner/sample-app', repositoryId: 22 }

    await reconcile(() => deploy.mock.calls.length === 0, app)
    expect(deploy.mock.calls[0]?.[0].stage).toBe('prod')
    expect(deploy).toHaveBeenCalledOnce()
    await expect(pendingOrgRepositories(source)).resolves.toStrictEqual([app])

    await reconcile(undefined, app)
    expect(deploy.mock.calls[1]?.[0].stage).toBe('pr-7')
    await expect(pendingOrgRepositories(source)).resolves.toStrictEqual([])
  })

  it('refuses a domain outside the controller account on both main and previews', async () => {
    const { reconcile, deploy, notice } = fixture('sample.not-example.com')

    await expect(reconcile()).rejects.toThrow('2 deployment(s) need attention')
    expect(deploy).not.toHaveBeenCalled()
    expect(notice.mock.calls).toStrictEqual([
      [
        `Failed owner/sample-app prod ${main}. Set appDomain to a hostname in an active zone visible to the controller’s Cloudflare token, or correct CLOUDFLARE_ACCOUNT_ID.`,
      ],
      [
        `Failed owner/sample-app pr-7 ${preview}. Set appDomain to a hostname in an active zone visible to the controller’s Cloudflare token, or correct CLOUDFLARE_ACCOUNT_ID.`,
      ],
    ])
  })

  it('preserves existing DNS and can still deploy the isolated PR', async () => {
    const { reconcile, deploy, cloudflare, notice } = fixture()
    const normal = cloudflare.getMockImplementation()

    cloudflare.mockImplementation((endpoint) =>
      String.includes('/dns_records?')(endpoint)
        ? Promise.resolve({
            success: true,
            result: [{ name: 'sample.example.com', type: 'CNAME' }],
            result_info: { total_pages: 1 },
          })
        : (normal?.(endpoint) ?? Promise.reject(new Error('No fixture responder'))),
    )

    await expect(reconcile()).rejects.toThrow('1 deployment(s) need attention')
    expect(deploy).toHaveBeenCalledOnce()
    expect(deploy.mock.calls[0]?.[0].stage).toBe('pr-7')
    expect(notice).toHaveBeenCalledWith(
      `Failed owner/sample-app prod ${main}. Check this hostname for existing A, AAAA, or CNAME records. Choose an unused appDomain or arrange a hostname migration.`,
    )
  })

  it('keeps unexpected provider messages out of deployment output', async () => {
    const { reconcile, deploy, cloudflare, notice } = fixture()

    cloudflare.mockRejectedValue(new Error('unexpected-provider-value'))

    await expect(reconcile()).rejects.toThrow('2 deployment(s) need attention')
    expect(deploy).not.toHaveBeenCalled()
    expect(notice.mock.calls).toStrictEqual([
      [`Failed owner/sample-app prod ${main}. Check source, hostname and provider configuration.`],
      [
        `Failed owner/sample-app pr-7 ${preview}. Check source, hostname and provider configuration.`,
      ],
    ])
  })
})
