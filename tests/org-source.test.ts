import { Array, String } from 'effect'
import { describe, expect, it, vi } from 'vitest'
import { configureOrgRepository, discoverOrgTargets, verifyOrgTarget } from '../scripts/org-source'
import type { OrgGitHub, OrgTarget } from '../scripts/org-source'

const organization = { login: 'Owner', id: 11, type: 'Organization' }
const account = { ...organization, type: 'User' }

const repo = {
  id: 22,
  name: 'sample-app',
  full_name: 'Owner/sample-app',
  owner: organization,
  private: true,
  visibility: 'private',
  archived: false,
  fork: false,
  disabled: false,
  default_branch: 'main',
}

const mainSha = String.repeat(40)('a')
const pullSha = String.repeat(40)('b')
const treeSha = String.repeat(40)('c')
const blobSha = String.repeat(40)('d')
const changedSha = String.repeat(40)('e')

const main = { name: 'main', commit: { sha: mainSha, commit: { tree: { sha: treeSha } } } }
const endpoint = `repos/${repo.full_name}`
const workflowPermissions = `${endpoint}/actions/permissions/workflow`
const repositories = 'orgs/Owner/repos?type=private&sort=full_name&direction=asc&per_page=100'

const accountRepositories =
  'user/repos?affiliation=owner&visibility=private&sort=full_name&direction=asc&per_page=100'

const pulls = `${endpoint}/pulls?state=open&base=main&per_page=100`

const push = (sha: string) =>
  `${endpoint}/actions/workflows/check.yml/runs?head_sha=${sha}&event=push&per_page=1`

const successful = (sha: string) => ({
  head_sha: sha,
  event: 'push',
  status: 'completed',
  conclusion: 'success',
})

const pull = {
  number: 123,
  state: 'open',
  base: { ref: 'main', repo },
  head: { sha: pullSha, repo },
}

const config = `// Deploy this app through the owner namespace.
export const appName = " Sample App ";
export const appDomain = 'sample.example.com'
`

const prodTarget: OrgTarget = {
  repository: repo.full_name,
  repositoryId: repo.id,
  stage: 'prod',
  sha: mainSha,
  mainSha,
  project: 'sample-app',
  domain: 'sample.example.com',
}

const pullTarget: OrgTarget = { ...prodTarget, stage: 'pr-123', sha: pullSha }

const settings = {
  has_issues: false,
  has_wiki: false,
  has_projects: false,
  allow_merge_commit: false,
  allow_rebase_merge: false,
  allow_squash_merge: true,
}

const fixture = (content = config, mode = '100644') => {
  const size = Buffer.byteLength(content)

  const responses = new Map<string, unknown>([
    ['users/owner', organization],
    [`${repositories}&page=1`, [repo]],
    [endpoint, { ...repo, ...settings }],
    [`${endpoint}/branches/main`, main],
    [
      `${endpoint}/git/trees/${treeSha}`,
      {
        sha: treeSha,
        truncated: false,
        tree: [{ path: 'app-config.ts', size, type: 'blob', mode, sha: blobSha }],
      },
    ],
    [
      `${endpoint}/git/blobs/${blobSha}`,
      {
        sha: blobSha,
        size,
        encoding: 'base64',
        content: Buffer.from(content).toString('base64'),
      },
    ],
    [`${pulls}&page=1`, [pull]],
    [`${endpoint}/pulls/${pull.number}`, pull],
    [push(mainSha), { workflow_runs: [successful(mainSha)] }],
    [push(pullSha), { workflow_runs: [successful(pullSha)] }],
  ])

  const github = vi.fn<OrgGitHub>((path, method) => {
    const read = method === undefined || method === 'GET'
    const key = read ? path : `${method} ${path}`

    if (!responses.has(key)) {
      return Promise.reject(new Error(`Unexpected fixture request ${key}`))
    }

    const response = responses.get(key)

    if (response instanceof Error) {
      return Promise.reject(response)
    }

    if (!read) {
      responses.set(path, response)
    }

    return Promise.resolve(response)
  })

  return { source: { owner: 'owner', controller: 'owner/controller', github }, responses, github }
}

describe(discoverOrgTargets, () => {
  it('paginates private candidates and open pulls, then returns their checked revisions', async () => {
    const { source, github, responses } = fixture()

    const ignored = (name: string, id: number) => ({
      ...repo,
      id,
      name,
      full_name: `Owner/${name}`,
    })

    const unrelated = [
      { ...ignored('another-owner', 1), owner: { ...organization, id: 12 } },
      { ...ignored('public', 2), private: false, visibility: 'public' },
      { ...ignored('internal', 3), visibility: 'internal' },
      { ...ignored('archive', 4), archived: true },
      { ...ignored('fork', 5), fork: true },
      { ...ignored('controller', 6) },
      { ...ignored('trunk', 7), default_branch: 'trunk' },
      { ...ignored('disabled', 8), disabled: true },
    ]

    const omitted = Array.makeBy(92, (index) => ({
      ...ignored(`archive-${index}`, 1000 + index),
      archived: true,
    }))

    responses.set(`${repositories}&page=1`, [...unrelated, ...omitted])
    responses.set(`${repositories}&page=2`, [repo])

    const forkPulls = Array.makeBy(100, (index) => ({
      ...pull,
      number: index + 1,
      head: { sha: pullSha, repo: { ...repo, id: 50 } },
    }))

    responses.set(`${pulls}&page=1`, forkPulls)
    responses.set(`${pulls}&page=2`, [
      { ...pull, number: 101, head: { ...pull.head, repo: null } },
      { ...pull, number: 102, base: { ...pull.base, ref: 'trunk' } },
      { ...pull, number: 103, state: 'closed' },
      pull,
    ])

    await expect(discoverOrgTargets(source)).resolves.toStrictEqual([prodTarget, pullTarget])
    expect(github.mock.calls).toStrictEqual([
      ['users/owner'],
      [`${repositories}&page=1`],
      [`${repositories}&page=2`],
      [`${endpoint}/branches/main`],
      [`${endpoint}/git/trees/${treeSha}`],
      [`${endpoint}/git/blobs/${blobSha}`],
      [push(mainSha)],
      [`${pulls}&page=1`],
      [`${pulls}&page=2`],
      [push(pullSha)],
    ])
  })

  it('uses the authenticated private listing for a personal namespace', async () => {
    const { source, github, responses } = fixture()
    responses.set('users/owner', account)
    responses.set('user', account)
    responses.set(`${accountRepositories}&page=1`, [{ ...repo, owner: account }])

    await expect(discoverOrgTargets(source)).resolves.toStrictEqual([prodTarget, pullTarget])
    expect(github).toHaveBeenCalledWith(`${accountRepositories}&page=1`)
  })

  it('rejects credentials for a different personal account', async () => {
    const { source, github, responses } = fixture()
    responses.set('users/owner', account)
    responses.set('user', { ...account, id: 52 })

    await expect(discoverOrgTargets(source)).rejects.toThrow('authentication as the selected owner')
    expect(github.mock.calls).toStrictEqual([['users/owner'], ['user']])
  })

  it.each([
    ['missing opt-in', "export const appName = 'Sample App'"],
    ['duplicate export', `${config}export const appName = 'Sample App'`],
    ['unsafe domain', String.replace('sample.example.com', 'https://sample.example.com')(config)],
    ['different slug', String.replace('Sample App', 'Other App')(config)],
    ['computed value', String.replace('" Sample App "', "('Sample' + ' App')")(config)],
    ['block-commented marker', `/*\n${config}\n*/`],
    ['extra code after a Unicode line terminator', `// allowed\u2028doStuff()\n${config}`],
  ])('ignores config containing %s', async (_reason, content) => {
    const { source, github } = fixture(content)

    await expect(discoverOrgTargets(source)).resolves.toStrictEqual([])
    expect(github).not.toHaveBeenCalledWith(push(mainSha))
  })

  it('ignores an app-config symlink', async () => {
    const { source, github } = fixture(config, '120000')

    await expect(discoverOrgTargets(source)).resolves.toStrictEqual([])
    expect(github).not.toHaveBeenCalledWith(`${endpoint}/git/blobs/${blobSha}`)
  })

  it('explains a configured hostname error without logging its value', async () => {
    const { source } = fixture(
      String.replace('sample.example.com', 'https://invalid-value')(config),
    )

    const notice = vi.fn<(message: string) => void>()

    await expect(discoverOrgTargets(source, notice)).resolves.toStrictEqual([])
    expect(notice.mock.calls).toStrictEqual([
      ['Skipped Owner/sample-app. Set appDomain to a hostname without a scheme or path.'],
    ])
  })

  it('skips a missing branch or check workflow and surfaces unexpected API failures', async () => {
    const { source, responses } = fixture()
    const absent = Object.assign(new Error('Resource absent'), { status: 404 })
    responses.set(push(mainSha), absent)

    await expect(discoverOrgTargets(source)).resolves.toStrictEqual([pullTarget])

    responses.set(`${endpoint}/branches/main`, absent)

    await expect(discoverOrgTargets(source)).resolves.toStrictEqual([])

    const forbidden = Object.assign(new Error('Forbidden'), { status: 403 })
    responses.set(`${endpoint}/branches/main`, forbidden)

    await expect(discoverOrgTargets(source)).rejects.toThrow(forbidden)
  })

  it('fails instead of silently dropping repositories beyond the pagination limit', async () => {
    const { source, responses } = fixture()
    const page = Array.makeBy(100, () => repo)

    for (let index = 1; index <= 101; index += 1) {
      responses.set(`${repositories}&page=${index}`, page)
    }

    await expect(discoverOrgTargets(source)).rejects.toThrow('pagination limit')
  })
})

describe(verifyOrgTarget, () => {
  it('accepts verified targets and rejects a ref that moved', async () => {
    const { source, responses } = fixture()

    await expect(verifyOrgTarget(source, prodTarget)).resolves.toBeUndefined()
    await expect(verifyOrgTarget(source, pullTarget)).resolves.toBeUndefined()

    responses.set(`${endpoint}/branches/main`, {
      ...main,
      commit: { ...main.commit, sha: changedSha },
    })
    responses.set(`${endpoint}/pulls/${pull.number}`, {
      ...pull,
      head: { ...pull.head, sha: changedSha },
    })

    await expect(verifyOrgTarget(source, prodTarget)).rejects.toThrow('no longer eligible')
    await expect(verifyOrgTarget(source, pullTarget)).rejects.toThrow('no longer eligible')
  })

  it('rechecks immutable repository identity and the current main opt-in', async () => {
    const { source, responses } = fixture(
      String.replace('sample.example.com', 'other.example.com')(config),
    )

    await expect(verifyOrgTarget(source, pullTarget)).rejects.toThrow('no longer eligible')

    responses.set(endpoint, { ...repo, id: 23 })

    await expect(verifyOrgTarget(source, prodTarget)).rejects.toThrow('no longer eligible')
  })

  it.each([
    { head_sha: changedSha },
    { event: 'pull_request' },
    { status: 'in_progress', conclusion: null },
    { conclusion: 'failure' },
  ])('requires a successful push check for the exact revision with %o', async (outcome) => {
    const { source, responses } = fixture()
    responses.set(push(pullSha), { workflow_runs: [{ ...successful(pullSha), ...outcome }] })

    await expect(discoverOrgTargets(source)).resolves.toStrictEqual([prodTarget])
    await expect(verifyOrgTarget(source, pullTarget)).rejects.toThrow('no longer eligible')
  })
})

describe(configureOrgRepository, () => {
  it('changes only the declared settings and enables pull request approval once', async () => {
    const { source, responses, github } = fixture()

    const permissions = {
      default_workflow_permissions: 'read',
      can_approve_pull_request_reviews: false,
    }

    responses.set(endpoint, { ...repo, ...settings, has_issues: true, allow_merge_commit: true })
    responses.set(workflowPermissions, permissions)
    responses.set(`PATCH ${endpoint}`, { ...repo, ...settings })
    responses.set(`PUT ${workflowPermissions}`, {
      ...permissions,
      can_approve_pull_request_reviews: true,
    })

    await configureOrgRepository(source, prodTarget)
    await configureOrgRepository(source, prodTarget)

    const writes = Array.filter<Parameters<OrgGitHub>>(
      ([, method]) => method === 'PATCH' || method === 'PUT',
    )(github.mock.calls)

    expect(writes).toStrictEqual([
      [endpoint, 'PATCH', settings],
      [
        workflowPermissions,
        'PUT',
        {
          default_workflow_permissions: 'read',
          can_approve_pull_request_reviews: true,
        },
      ],
    ])
  })

  it('rejects a stale target before any writes', async () => {
    const { source, responses, github } = fixture()
    responses.set(endpoint, { ...repo, visibility: 'public' })

    await expect(configureOrgRepository(source, prodTarget)).rejects.toThrow('no longer eligible')

    const allReads = Array.every<Parameters<OrgGitHub>>(([, method]) => method === undefined)(
      github.mock.calls,
    )

    expect(allReads).toBeTruthy()
  })
})
