import { Array, Schema, String } from 'effect'
import { alchemyProjectSlug } from './alchemy-target'

export type OrgGitHub = (
  path: string,
  method?: 'GET' | 'PATCH' | 'POST' | 'PUT',
  data?: Schema.JsonObject,
) => Promise<unknown>

export type OrgSource = { owner: string; controller: string; github: OrgGitHub }

export type OrgRepositoryHint = { repository: string; repositoryId: number }

type Notice = (message: string) => void

export type OrgTarget = {
  repository: string
  repositoryId: number
  stage: string
  sha: string
  mainSha: string
  project: string
  domain: string
}

const githubLogin = /^[A-Za-z\d](?:[A-Za-z\d-]{0,37}[A-Za-z\d])?$/u

const githubRepository =
  /^[A-Za-z\d](?:[A-Za-z\d-]{0,37}[A-Za-z\d])?\/(?!\.{1,2}$)[A-Za-z\d._-]{1,100}$/u

const previewStage = /^pr-(?<number>[1-9][0-9]{0,8})$/u
const domainPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u

const configExport =
  /^export[ \t]+const[ \t]+(?<key>appName|appDomain)[ \t]*=[ \t]*(?:'(?<singleQuoted>[^'\\]*)'|"(?<doubleQuoted>[^"\\]*)")[ \t]*;?$/u

const maxConfigBytes = 4096

const Id = Schema.Finite.check(Schema.makeFilter((id) => Number.isSafeInteger(id) && id > 0))
const RefSha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u))

const Owner = Schema.Struct({
  id: Id,
  login: Schema.String.check(Schema.isPattern(githubLogin)),
  type: Schema.Literals(['User', 'Organization']),
})

const RepositoryResponse = Schema.Struct({
  id: Id,
  name: Schema.String,
  full_name: Schema.String.check(Schema.isPattern(githubRepository)),
  owner: Owner,
  private: Schema.Boolean,
  visibility: Schema.String,
  archived: Schema.Boolean,
  fork: Schema.Boolean,
  disabled: Schema.Boolean,
  default_branch: Schema.String,
})

const Main = Schema.Struct({
  name: Schema.Literal('main'),
  commit: Schema.Struct({
    sha: RefSha,
    commit: Schema.Struct({ tree: Schema.Struct({ sha: RefSha }) }),
  }),
})

const Tree = Schema.Struct({
  sha: RefSha,
  truncated: Schema.Boolean,
  tree: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      mode: Schema.String,
      type: Schema.String,
      sha: RefSha,
      size: Schema.optionalKey(Schema.Finite),
    }),
  ),
})

const Blob = Schema.Struct({
  sha: RefSha,
  size: Schema.Finite,
  encoding: Schema.Literal('base64'),
  content: Schema.String,
})

const PullRepository = Schema.NullOr(Schema.Struct({ id: Id, full_name: Schema.String }))

const Pull = Schema.Struct({
  number: Id,
  state: Schema.String,
  base: Schema.Struct({ ref: Schema.String, repo: PullRepository }),
  head: Schema.Struct({ sha: RefSha, repo: PullRepository }),
})

const Runs = Schema.Struct({
  workflow_runs: Schema.Array(
    Schema.Struct({
      head_sha: RefSha,
      event: Schema.String,
      status: Schema.String,
      conclusion: Schema.NullOr(Schema.String),
    }),
  ),
})

const WorkflowPermissions = Schema.Struct({
  default_workflow_permissions: Schema.Literals(['read', 'write']),
  can_approve_pull_request_reviews: Schema.Boolean,
})

const repositorySettings = {
  has_issues: false,
  has_wiki: false,
  has_projects: false,
  allow_merge_commit: false,
  allow_rebase_merge: false,
  allow_squash_merge: true,
} as const

const RepositorySettings = Schema.Struct({
  has_issues: Schema.Literal(repositorySettings.has_issues),
  has_wiki: Schema.Literal(repositorySettings.has_wiki),
  has_projects: Schema.Literal(repositorySettings.has_projects),
  allow_merge_commit: Schema.Literal(repositorySettings.allow_merge_commit),
  allow_rebase_merge: Schema.Literal(repositorySettings.allow_rebase_merge),
  allow_squash_merge: Schema.Literal(repositorySettings.allow_squash_merge),
})

type Repository = typeof RepositoryResponse.Type

const GitHubNotFound = Schema.Struct({ status: Schema.Literal(404) })

const readResponse = <S extends Schema.Decoder<unknown>>(
  schema: S,
  value: unknown,
  resource: string,
) => {
  const decoded = Schema.decodeUnknownOption(schema)(value)

  if (decoded._tag === 'None') {
    throw new Error(`Unexpected GitHub response for ${resource}.`)
  }

  return decoded.value
}

const readOptional = async (github: OrgGitHub, path: string) => {
  try {
    return await github(path)
  } catch (error) {
    if (Schema.is(GitHubNotFound)(error)) {
      return null
    }

    throw error
  }
}

const readPages = async <S extends Schema.Decoder<unknown>>(
  github: OrgGitHub,
  endpoint: string,
  schema: S,
) => {
  const pageSize = 100
  const maxPages = 100
  const items: S['Type'][] = []
  const pageSchema = Schema.Array(schema)

  for (let page = 1; page <= maxPages + 1; page += 1) {
    const batch = readResponse(
      pageSchema,
      await github(`${endpoint}&per_page=${pageSize}&page=${page}`),
      'a paginated list',
    )

    if (batch.length > pageSize || (page > maxPages && batch.length > 0)) {
      throw new Error('GitHub discovery exceeded its pagination limit.')
    }

    items.push(...batch)

    if (batch.length < pageSize) {
      return items
    }
  }

  throw new Error('GitHub discovery exceeded its pagination limit.')
}

const readOwner = async ({ owner, controller, github }: OrgSource) => {
  if (!githubLogin.test(owner) || !githubRepository.test(controller)) {
    throw new Error('GitHub discovery requires a valid owner namespace.')
  }

  const namespace = readResponse(Owner, await github(`users/${owner}`), 'the selected owner')

  if (String.toLowerCase(namespace.login) !== String.toLowerCase(owner)) {
    throw new Error('GitHub returned a different owner namespace.')
  }

  if (namespace.type === 'User') {
    const account = readResponse(Owner, await github('user'), 'the authenticated account')

    if (account.id !== namespace.id || account.type !== 'User') {
      throw new Error(
        'Personal repository discovery requires authentication as the selected owner.',
      )
    }
  }

  return namespace
}

const eligibleRepository = (
  repository: Repository,
  owner: typeof Owner.Type,
  controller: string | undefined,
  requireMain = true,
) =>
  repository.owner.id === owner.id &&
  repository.owner.type === owner.type &&
  String.toLowerCase(repository.owner.login) === String.toLowerCase(owner.login) &&
  String.toLowerCase(repository.full_name) ===
    String.toLowerCase(`${owner.login}/${repository.name}`) &&
  (controller === undefined ||
    String.toLowerCase(repository.full_name) !== String.toLowerCase(controller)) &&
  repository.private &&
  repository.visibility === 'private' &&
  !repository.archived &&
  !repository.fork &&
  !repository.disabled &&
  (!requireMain || repository.default_branch === 'main')

export const parseOrgAppConfig = (
  content: string,
  repository?: Pick<Repository, 'name' | 'full_name'>,
  notice?: Notice,
) => {
  const values = new Map<string, string>()

  const skip = (reason: string) => {
    notice?.(repository === undefined ? reason : `Skipped ${repository.full_name}. ${reason}`)

    return null
  }

  if (!String.includes('appDomain')(content)) {
    return null
  }

  for (const line of String.split(content, /\r\n?|\n|\u2028|\u2029/u)) {
    const trimmed = String.trim(line)

    if (trimmed === '' || String.startsWith('//')(trimmed)) {
      continue
    }

    const { key, singleQuoted, doubleQuoted } = configExport.exec(trimmed)?.groups ?? {}
    const value = singleQuoted ?? doubleQuoted

    if (key === undefined || value === undefined || /\p{Cc}/u.test(value) || values.has(key)) {
      return skip('Use literal appName and appDomain exports in app-config.ts.')
    }

    values.set(key, value)
  }

  const name = values.get('appName')
  const domain = values.get('appDomain')
  const project = name === undefined ? undefined : alchemyProjectSlug(name)

  if (domain === '') {
    return null
  }

  if (
    project === undefined ||
    (repository !== undefined && project !== String.toLowerCase(repository.name))
  ) {
    return skip('The appName-derived slug must match the repository name.')
  }

  if (domain === undefined || domain.length > 253 || !domainPattern.test(domain)) {
    return skip('Set appDomain to a hostname without a scheme or path.')
  }

  return { project, domain }
}

const readApp = async (github: OrgGitHub, repository: Repository, notice?: Notice) => {
  const endpoint = `repos/${repository.full_name}`
  const branch = await readOptional(github, `${endpoint}/branches/main`)

  if (branch === null) {
    return null
  }

  const { commit } = readResponse(Main, branch, 'the main branch')
  const treeSha = commit.commit.tree.sha
  const tree = readResponse(Tree, await github(`${endpoint}/git/trees/${treeSha}`), 'the main tree')

  if (tree.sha !== treeSha || tree.truncated) {
    throw new Error('GitHub did not return the complete tree for the selected main commit.')
  }

  const entries = Array.filter<(typeof Tree.Type.tree)[number]>(
    ({ path }) => path === 'app-config.ts',
  )(tree.tree)

  const [entry] = entries

  if (
    entries.length !== 1 ||
    entry === undefined ||
    entry.type !== 'blob' ||
    (entry.mode !== '100644' && entry.mode !== '100755') ||
    entry.size === undefined ||
    entry.size < 1 ||
    entry.size > maxConfigBytes
  ) {
    return null
  }

  const blob = readResponse(
    Blob,
    await github(`${endpoint}/git/blobs/${entry.sha}`),
    'the app config',
  )

  const base64 = String.replaceAll(/[\r\n]/gu, '')(blob.content)
  const decoded = Buffer.from(base64, 'base64')

  if (
    blob.sha !== entry.sha ||
    blob.size !== entry.size ||
    decoded.length !== entry.size ||
    decoded.toString('base64') !== base64
  ) {
    throw new Error('GitHub returned invalid app config content.')
  }

  const content = decoded.toString('utf-8')

  if (!decoded.equals(Buffer.from(content))) {
    return null
  }

  const config = parseOrgAppConfig(content, repository, notice)

  return config === null ? null : { ...config, mainSha: commit.sha }
}

const matchingPull = (pull: typeof Pull.Type, repository: Repository) =>
  pull.state === 'open' &&
  pull.base.ref === 'main' &&
  Array.every(
    [pull.head.repo, pull.base.repo],
    (refRepository) =>
      refRepository?.id === repository.id &&
      String.toLowerCase(refRepository.full_name) === String.toLowerCase(repository.full_name),
  )

const passedPush = async (github: OrgGitHub, repository: string, sha: string) => {
  const response = await readOptional(
    github,
    `repos/${repository}/actions/workflows/check.yml/runs?head_sha=${sha}&event=push&per_page=1`,
  )

  if (response === null) {
    return false
  }

  const {
    workflow_runs: [run],
  } = readResponse(Runs, response, 'the check workflow runs')

  return (
    run?.head_sha === sha &&
    run.event === 'push' &&
    run.status === 'completed' &&
    run.conclusion === 'success'
  )
}

const sourceRepositories = async (
  github: OrgGitHub,
  owner: typeof Owner.Type,
  hint: OrgRepositoryHint | undefined,
) => {
  if (hint === undefined) {
    const endpoint =
      owner.type === 'Organization'
        ? `orgs/${owner.login}/repos?type=private`
        : 'user/repos?affiliation=owner&visibility=private'

    return await readPages(github, `${endpoint}&sort=full_name&direction=asc`, RepositoryResponse)
  }

  if (!githubRepository.test(hint.repository) || !Schema.is(Id)(hint.repositoryId)) {
    throw new Error('The repository event has an invalid repository identity.')
  }

  const response = await readOptional(github, `repos/${hint.repository}`)

  if (response === null) {
    return []
  }

  const repository = readResponse(RepositoryResponse, response, 'the event repository')

  return repository.id === hint.repositoryId && repository.full_name === hint.repository
    ? [repository]
    : []
}

export const discoverOrgTargets = async (
  source: OrgSource,
  notice?: Notice,
  hint?: OrgRepositoryHint,
): Promise<OrgTarget[]> => {
  const { controller, github } = source
  const owner = await readOwner(source)

  const repositories = await sourceRepositories(github, owner, hint)

  const targets: OrgTarget[] = []
  const seen = new Set<number>()

  for (const repository of repositories) {
    if (seen.has(repository.id) || !eligibleRepository(repository, owner, controller)) {
      continue
    }

    seen.add(repository.id)
    const app = await readApp(github, repository, notice)

    if (app === null) {
      continue
    }

    const { project, domain, mainSha } = app

    const identity = {
      repository: repository.full_name,
      repositoryId: repository.id,
      project,
      domain,
      mainSha,
    }

    if (await passedPush(github, identity.repository, mainSha)) {
      targets.push({ ...identity, stage: 'prod', sha: mainSha })
    } else {
      notice?.(`Waiting for a successful main push check in ${identity.repository}.`)
    }

    const pulls = await readPages(
      github,
      `repos/${identity.repository}/pulls?state=open&base=main`,
      Pull,
    )

    const seenPulls = new Set<number>()

    for (const pull of pulls) {
      const stage = `pr-${pull.number}`

      if (
        seenPulls.has(pull.number) ||
        !previewStage.test(stage) ||
        !matchingPull(pull, repository)
      ) {
        continue
      }

      seenPulls.add(pull.number)

      if (await passedPush(github, identity.repository, pull.head.sha)) {
        targets.push({ ...identity, stage, sha: pull.head.sha })
      } else {
        notice?.(
          `Waiting for a successful push check in ${identity.repository} PR #${pull.number}.`,
        )
      }
    }
  }

  return targets
}

const matchesCurrentPull = async (
  github: OrgGitHub,
  pullNumber: string,
  target: OrgTarget,
  repository: Repository,
) => {
  const response = await readOptional(github, `repos/${target.repository}/pulls/${pullNumber}`)

  if (response === null) {
    return false
  }

  const pull = readResponse(Pull, response, 'the target pull request')

  return (
    pull.number.toString() === pullNumber &&
    pull.head.sha === target.sha &&
    matchingPull(pull, repository)
  )
}

const verifiedRepository = async (source: OrgSource, target: OrgTarget) => {
  const { github, controller } = source
  const pullNumber = previewStage.exec(target.stage)?.groups?.['number']
  const ineligible = new Error('The exact GitHub deployment target is no longer eligible.')

  if (
    (target.stage !== 'prod' && pullNumber === undefined) ||
    !Schema.is(RefSha)(target.sha) ||
    !githubRepository.test(target.repository)
  ) {
    throw ineligible
  }

  const owner = await readOwner(source)
  const endpoint = `repos/${target.repository}`
  const response = await readOptional(github, endpoint)

  if (response === null) {
    throw ineligible
  }

  const repository = readResponse(RepositoryResponse, response, 'the target repository')

  if (
    repository.id !== target.repositoryId ||
    String.toLowerCase(repository.full_name) !== String.toLowerCase(target.repository) ||
    !eligibleRepository(repository, owner, controller)
  ) {
    throw ineligible
  }

  const app = await readApp(github, repository)

  if (
    app?.project !== target.project ||
    app.domain !== target.domain ||
    app.mainSha !== target.mainSha
  ) {
    throw ineligible
  }

  const matchesRef =
    pullNumber === undefined
      ? app.mainSha === target.sha
      : await matchesCurrentPull(github, pullNumber, target, repository)

  if (!matchesRef || !(await passedPush(github, repository.full_name, target.sha))) {
    throw ineligible
  }

  return { response, repository }
}

export const verifyOrgTarget = async (source: OrgSource, target: OrgTarget): Promise<void> => {
  await verifiedRepository(source, target)
}

export const applyOrgRepositoryPreferences = async (
  github: OrgGitHub,
  response: unknown,
  expected: OrgRepositoryHint,
  requireMain = true,
): Promise<void> => {
  const repository = readResponse(
    RepositoryResponse,
    response,
    'the private application repository',
  )

  if (
    repository.id !== expected.repositoryId ||
    repository.full_name !== expected.repository ||
    !eligibleRepository(repository, repository.owner, undefined, requireMain)
  ) {
    throw new Error('GitHub returned a different or ineligible application repository.')
  }

  const endpoint = `repos/${repository.full_name}`
  const workflowEndpoint = `${endpoint}/actions/permissions/workflow`

  const readPermissions = async () =>
    readResponse(WorkflowPermissions, await github(workflowEndpoint), 'the workflow permissions')

  const baseline = await readPermissions()

  if (!Schema.is(RepositorySettings)(response)) {
    const updated = await github(endpoint, 'PATCH', repositorySettings)

    if (
      !Schema.is(RepositorySettings)(updated) ||
      readResponse(RepositoryResponse, updated, 'the updated repository').id !== repository.id
    ) {
      throw new Error('GitHub did not apply the selected repository settings.')
    }
  }

  if (!baseline.can_approve_pull_request_reviews) {
    await github(workflowEndpoint, 'PUT', {
      default_workflow_permissions: baseline.default_workflow_permissions,
      can_approve_pull_request_reviews: true,
    })
    const permissions = await readPermissions()

    if (
      !permissions.can_approve_pull_request_reviews ||
      permissions.default_workflow_permissions !== baseline.default_workflow_permissions
    ) {
      throw new Error('GitHub did not apply the selected workflow permissions.')
    }
  }
}

export const configureOrgRepository = async (source: OrgSource, target: OrgTarget) => {
  const { response } = await verifiedRepository(source, target)

  await applyOrgRepositoryPreferences(source.github, response, target)
}
