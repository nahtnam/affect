import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { argv, env, stderr, stdout } from 'node:process'
import { Array, Option, Schema, String } from 'effect'
import { applyOrgRepositoryPreferences, parseOrgAppConfig } from './org-source'

const githubLogin = /^[A-Za-z\d](?:[A-Za-z\d-]{0,37}[A-Za-z\d])?$/u
const login = Schema.String.check(Schema.isPattern(githubLogin))
const id = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }))

const namespace = Schema.Struct({
  id,
  login,
  type: Schema.Literals(['User', 'Organization']),
})

const repositoryResponse = Schema.Struct({
  id,
  full_name: Schema.String,
  owner: namespace,
  private: Schema.Literal(true),
  visibility: Schema.Literal('private'),
  default_branch: Schema.String,
})

const sha = Schema.String.check(Schema.isPattern(/^[a-f\d]{40}$/u))

const checkpointJson = Schema.fromJsonString(
  Schema.Struct({
    repository: Schema.String,
    repositoryId: id,
    revision: sha,
  }),
)

const mainRef = 'refs/heads/main'
const readJson = Schema.decodeOption(Schema.fromJsonString(Schema.Json))
const encodeJson = Schema.encodeOption(Schema.fromJsonString(Schema.Json))

class GitHubRequestError extends Schema.TaggedError<
  GitHubRequestError,
  { readonly brand: unique symbol }
>()('GitHubRequestError', {
  message: Schema.String,
  status: Schema.Int,
}) {}

const readResponse = <S extends Schema.Decoder<unknown>>(
  schema: S,
  value: Schema.Json | undefined,
  resource: string,
) => {
  const decoded = Schema.decodeOption(schema)(value)

  if (Option.isNone(decoded)) {
    throw new Error(`Unexpected GitHub response for ${resource}.`)
  }

  return decoded.value
}

const nativeEnv = {
  HOME: env['HOME'],
  PATH: env['PATH'],
  TMPDIR: env['TMPDIR'],
  XDG_CONFIG_HOME: env['XDG_CONFIG_HOME'],
  XDG_DATA_HOME: env['XDG_DATA_HOME'],
  LC_ALL: 'C',
  GIT_TERMINAL_PROMPT: '0',
}

// Only the native GitHub commands need access to the owner's GitHub CLI login.
const githubEnv = {
  ...nativeEnv,
  GH_CONFIG_DIR: env['GH_CONFIG_DIR'],
  GH_TOKEN: env['GH_TOKEN'],
  GITHUB_TOKEN: env['GITHUB_TOKEN'],
  GH_PROMPT_DISABLED: '1',
  NO_COLOR: '1',
}

const runGit = (args: string[], failure: string, commandEnv = nativeEnv) => {
  const result = spawnSync('git', args, { env: commandEnv, timeout: 60_000 })

  if (result.status !== 0) {
    throw new Error(failure)
  }

  return result.stdout
}

const githubRequest = (
  endpoint: string,
  method?: 'GET' | 'PATCH' | 'POST' | 'PUT',
  data?: Schema.JsonObject,
) => {
  const requestMethod = method ?? 'GET'

  const args = [
    'api',
    '--hostname',
    'github.com',
    '--include',
    '--header',
    'X-GitHub-Api-Version: 2022-11-28',
    '--method',
    requestMethod,
    endpoint,
  ]

  let input: string | undefined

  if (data !== undefined) {
    const encoded = encodeJson(data)

    if (Option.isNone(encoded)) {
      throw new Error('The GitHub request body could not be encoded.')
    }

    args.push('--input', '-')
    input = encoded.value
  }

  const result = spawnSync('gh', args, {
    encoding: 'utf-8',
    env: githubEnv,
    input,
    timeout: 30_000,
  })

  const response = result.stdout ?? ''
  const status = Number(/^HTTP\/\d(?:\.\d)? (?<status>\d{3})\b/u.exec(response)?.groups?.['status'])
  const headers = /\r?\n\r?\n/u.exec(response)

  if (headers === null || !Number.isInteger(status)) {
    throw new Error('Could not reach GitHub.com. Check that gh is installed and signed in.')
  }

  if (status >= 400) {
    const reason =
      requestMethod === 'PUT' && status === 409
        ? 'The owning organization prevented changing the workflow approval setting (HTTP 409).'
        : `GitHub returned HTTP ${status}.`

    throw GitHubRequestError.make({ message: reason, status })
  }

  const expectedStatus = { GET: 200, PATCH: 200, POST: 201, PUT: 204 }[requestMethod]

  if (result.status !== 0 || status !== expectedStatus) {
    throw new Error(`Unexpected HTTP ${status} response from GitHub.`)
  }

  if (status === 204) {
    return { body: undefined, headers: '' }
  }

  const body = String.slice(headers.index + headers[0].length)(response)

  if (status === 201 && String.trim(body) === '') {
    return { body: undefined, headers: String.slice(0, headers.index)(response) }
  }

  const decoded = readJson(body)

  if (Option.isNone(decoded)) {
    throw new Error('GitHub did not return valid JSON.')
  }

  return { body: decoded.value, headers: String.slice(0, headers.index)(response) }
}

const github = (
  endpoint: string,
  method?: 'GET' | 'PATCH' | 'POST' | 'PUT',
  data?: Schema.JsonObject,
) => Promise.resolve(githubRequest(endpoint, method, data).body)

const relayVariable = 'AFFECT_DEPLOY_RELAY_URL'

const readRelay = async (owner: string) => {
  const anchor = env['AFFECT_DEPLOY_CONTROLLER'] ?? `${owner}/affect`

  if (
    !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/u.test(anchor) ||
    !String.startsWith(`${owner}/`)(anchor)
  ) {
    throw new Error('Choose an Affect deployment repository in the app namespace.')
  }

  try {
    const value = await github(`repos/${anchor}/actions/variables/${relayVariable}`)

    const result = readResponse(
      Schema.Struct({
        value: Schema.String.check(
          Schema.isPattern(/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev\/github$/u),
        ),
      }),
      value,
      'the optional deployment wake URL',
    )

    return result.value
  } catch (error) {
    if (Schema.is(GitHubRequestError)(error) && (error.status === 404 || error.status === 403)) {
      return null
    }

    throw error
  }
}

const readCheckpoint = (checkpointPath: string, entry: { isFile: () => boolean; size: number }) => {
  if (!entry.isFile() || entry.size > 512) {
    throw new Error('The local bootstrap record is invalid.')
  }

  return Option.getOrThrowWith(
    Schema.decodeOption(checkpointJson)(readFileSync(checkpointPath, 'utf-8')),
    () => new Error('The local bootstrap record is invalid.'),
  )
}

const localConfig = () => {
  const branch = runGit(['symbolic-ref', 'HEAD'], 'Check out local main before bootstrapping.')

  const workingTree = runGit(
    ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none'],
    'Could not inspect the Git working tree.',
  )

  if (String.trim(branch.toString()) !== mainRef || workingTree.length !== 0) {
    throw new Error('Check out local main and commit all changes before bootstrapping.')
  }

  const remotes = String.split(
    runGit(['remote'], 'Could not inspect Git remotes.').toString(),
    '\n',
  )

  const gitDirectory = String.trim(
    runGit(['rev-parse', '--absolute-git-dir'], 'Could not locate the Git directory.').toString(),
  )

  const checkpointPath = path.join(gitDirectory, 'affect-bootstrap.json')

  const entry = lstatSync(checkpointPath, { throwIfNoEntry: false })
  const checkpoint = entry === undefined ? null : readCheckpoint(checkpointPath, entry)
  const hasOrigin = Array.contains(remotes, 'origin')

  if (hasOrigin && checkpoint === null) {
    throw new Error('This checkout already has an origin. Use a fresh checkout without an origin.')
  }

  const revision = String.trim(
    runGit(
      ['rev-parse', '--verify', `${mainRef}^{commit}`],
      'Local main needs a commit.',
    ).toString(),
  )

  if (!Schema.is(sha)(revision)) {
    throw new Error('Local main needs a GitHub-compatible commit.')
  }

  const invalidConfig =
    'Commit literal appName and appDomain exports with a valid app name and hostname.'

  const configEntry = runGit(['ls-tree', revision, '--', 'app-config.ts'], invalidConfig).toString()

  if (!/^100(?:644|755) blob [a-f\d]{40}\tapp-config\.ts\n$/u.test(configEntry)) {
    throw new Error(invalidConfig)
  }

  const config = runGit(['cat-file', 'blob', `${revision}:app-config.ts`], invalidConfig)

  if (config.length === 0 || config.length > 4096) {
    throw new Error(invalidConfig)
  }

  let content: string

  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(config)
  } catch {
    throw new Error(invalidConfig)
  }

  const app = parseOrgAppConfig(content)

  if (app === null) {
    throw new Error(invalidConfig)
  }

  return { ...app, revision, checkpoint, checkpointPath, hasOrigin }
}

const githubOwner = async (requestedOwner: string | undefined, revision: string) => {
  const { body, headers } = githubRequest('user')
  const user = readResponse(namespace, body, 'the authenticated account')

  if (user.type !== 'User') {
    throw new Error('Sign in to GitHub.com with a user account before bootstrapping.')
  }

  // GitHub reports OAuth scopes for classic and OAuth credentials, and omits this header for fine-grained credentials.
  const scopes = /^X-OAuth-Scopes:[ \t]*(?<value>[^\r\n]*)\r?$/imu.exec(headers)?.groups?.['value']

  if (
    scopes !== undefined &&
    !Array.contains(Array.map(String.split(scopes, ','), String.trim), 'workflow') &&
    runGit(
      ['log', '-1', '--format=%H', revision, '--', '.github/workflows'],
      'Could not check for committed GitHub workflow files.',
    ).length !== 0
  ) {
    throw new Error(
      'The current GitHub credential needs workflow permission to push this history. For a gh OAuth login, run gh auth refresh --hostname github.com --scopes workflow.',
    )
  }

  if (
    requestedOwner === undefined ||
    String.toLowerCase(requestedOwner) === String.toLowerCase(user.login)
  ) {
    return user
  }

  const owner = readResponse(
    namespace,
    await github(`users/${requestedOwner}`),
    'the selected owner',
  )

  if (
    owner.type !== 'Organization' ||
    String.toLowerCase(owner.login) !== String.toLowerCase(requestedOwner)
  ) {
    throw new Error('Select your signed-in GitHub account or a GitHub organization.')
  }

  return owner
}

const readGitHubOptional = async (endpoint: string) => {
  try {
    return await github(endpoint)
  } catch (error) {
    if (Schema.is(GitHubRequestError)(error) && error.status === 404) {
      return null
    }

    throw error
  }
}

const configureRelay = async (endpoint: string, relay: string | null) => {
  if (relay === null) {
    return
  }

  const variables = `${endpoint}/actions/variables`
  const existing = await readGitHubOptional(`${variables}/${relayVariable}`)

  if (existing === null) {
    await github(variables, 'POST', { name: relayVariable, value: relay })
  } else if (!Schema.is(Schema.Struct({ value: Schema.Literal(relay) }))(existing)) {
    throw new Error('The existing deployment wake URL differs from the trusted repository setting.')
  }
}

const verifyResumeCheckout = ({
  checkpoint,
  revision,
  repository,
  hasOrigin,
  gitUrl,
}: Pick<ReturnType<typeof localConfig>, 'checkpoint' | 'revision' | 'hasOrigin'> & {
  repository: string
  gitUrl: string
}) => {
  if (
    checkpoint !== null &&
    (checkpoint.repository !== repository || checkpoint.revision !== revision)
  ) {
    throw new Error('Resume bootstrap from the same repository name and local main commit.')
  }

  if (
    hasOrigin &&
    String.trim(
      runGit(['remote', 'get-url', 'origin'], 'Could not verify local origin.').toString(),
    ) !== gitUrl
  ) {
    throw new Error('The existing origin points to a different repository.')
  }
}

const eligibleBootstrapRepository = async (
  endpoint: string,
  repository: string,
  recovering: boolean,
) => {
  const existing = await readGitHubOptional(endpoint)

  if (!recovering && existing !== null) {
    throw new Error(`GitHub repository ${repository} already exists. Choose a new app name.`)
  }

  if (recovering && existing === null) {
    throw new Error('The repository in the local bootstrap record is missing.')
  }

  return existing
}

const finishBootstrap = async ({
  revision,
  endpoint,
  verifyRepository,
  hasOrigin,
  gitUrl,
  checkpointPath,
  pushed,
}: {
  revision: string
  endpoint: string
  verifyRepository: () => Promise<typeof repositoryResponse.Type>
  hasOrigin: boolean
  gitUrl: string
  checkpointPath: string
  pushed: boolean
}) => {
  const branch = readResponse(
    Schema.Struct({
      name: Schema.Literal('main'),
      commit: Schema.Struct({ sha: Schema.Literal(revision) }),
    }),
    await github(`${endpoint}/branches/main`),
    'the pushed main branch',
  )

  const current = await verifyRepository()

  if (current.default_branch !== branch.name) {
    await github(endpoint, 'PATCH', { default_branch: branch.name })
    const updated = await verifyRepository()

    if (updated.default_branch !== branch.name) {
      throw new Error('GitHub did not set main as the default branch.')
    }
  }

  if (!hasOrigin) {
    runGit(['remote', 'add', 'origin', gitUrl], 'Could not install the new local origin.')
  }

  runGit(
    ['remote', 'set-url', '--push', 'origin', gitUrl],
    'Could not set the new origin push URL.',
  )

  if (pushed) {
    runGit(
      ['update-ref', 'refs/remotes/origin/main', revision],
      'Could not restore the checked remote-tracking ref.',
    )
  }

  runGit(
    ['branch', '--set-upstream-to=origin/main', 'main'],
    'Could not set local main to track origin/main.',
  )

  unlinkSync(checkpointPath)
}

const bootstrap = async (args: string[]) => {
  const [requestedOwner, extra] = args

  if (extra !== undefined || (requestedOwner !== undefined && !Schema.is(login)(requestedOwner))) {
    throw new Error('Usage: bun run infra:bootstrap [OWNER]')
  }

  const { project, revision, checkpoint, checkpointPath, hasOrigin } = localConfig()
  const owner = await githubOwner(requestedOwner, revision)
  const repository = `${owner.login}/${project}`
  const endpoint = `repos/${repository}`
  const url = `https://github.com/${repository}`
  const gitUrl = `${url}.git`

  verifyResumeCheckout({ checkpoint, revision, repository, hasOrigin, gitUrl })

  const remote = [
    '-c',
    `remote.origin.url=${gitUrl}`,
    '-c',
    `remote.origin.pushurl=${gitUrl}`,
    '-c',
    'remote.origin.fetch=refs/heads/main:refs/remotes/origin/main',
  ]

  const gitAuth = [
    '-c',
    'credential.helper=',
    '-c',
    'credential.helper=!gh auth git-credential',
    '-c',
    'http.followRedirects=false',
  ]

  const readRepository = (response: Schema.Json | undefined) => {
    const created = readResponse(repositoryResponse, response, 'the private application repository')

    if (
      created.full_name !== repository ||
      created.owner.id !== owner.id ||
      created.owner.type !== owner.type ||
      created.owner.login !== owner.login
    ) {
      throw new Error('GitHub returned a different application repository.')
    }

    return created
  }

  // The explicit push URL prevents pushInsteadOf from changing the push destination.
  const effectiveUrl = runGit(
    [...remote, 'ls-remote', '--get-url', 'origin'],
    'Could not verify the GitHub remote URL.',
  )

  if (String.trim(effectiveUrl.toString()) !== gitUrl) {
    throw new Error('Git rewrites the GitHub remote URL. Check your Git remote configuration.')
  }

  const existing = await eligibleBootstrapRepository(endpoint, repository, checkpoint !== null)
  const relay = await readRelay(owner.login)

  stdout.write(
    `${checkpoint === null ? 'Creating' : 'Resuming'} private ${url} from local main ${revision}.\n`,
  )

  try {
    const response =
      existing ??
      (await github(
        owner.type === 'Organization' ? `orgs/${owner.login}/repos` : 'user/repos',
        'POST',
        {
          name: project,
          private: true,
          auto_init: false,
        },
      ))

    const { id: repositoryId } = readRepository(response)

    if (checkpoint === null) {
      const record = Option.getOrThrow(
        Schema.encodeOption(checkpointJson)({ repository, repositoryId, revision }),
      )

      writeFileSync(checkpointPath, record, { mode: 0o600, flag: 'wx' })
    } else if (checkpoint.repositoryId !== repositoryId) {
      throw new Error('The GitHub repository no longer matches the bootstrap record.')
    }

    const verifyRepository = async () => {
      const current = readRepository(await github(endpoint))

      if (current.id !== repositoryId) {
        throw new Error('The GitHub repository identity changed during bootstrap.')
      }

      return current
    }

    const refs = runGit(
      [...gitAuth, ...remote, 'ls-remote', '--refs', 'origin'],
      'Could not verify that the new GitHub repository is empty.',
      githubEnv,
    )

    const pushed =
      checkpoint !== null &&
      Array.contains(String.split('\n')(refs.toString()), `${revision}\t${mainRef}`)

    if (!pushed && (refs.length !== 0 || hasOrigin)) {
      throw new Error('The new GitHub repository already has refs.')
    }

    await applyOrgRepositoryPreferences(github, response, { repository, repositoryId }, false)
    await verifyRepository()
    await configureRelay(endpoint, relay)

    if (!pushed) {
      runGit(
        [
          ...gitAuth,
          ...remote,
          'push',
          '--no-follow-tags',
          '--recurse-submodules=no',
          `--force-with-lease=${mainRef}:`,
          'origin',
          `${revision}:${mainRef}`,
        ],
        'Could not push the checked local main into the empty GitHub repository.',
        githubEnv,
      )
    }

    await finishBootstrap({
      revision,
      endpoint,
      verifyRepository,
      hasOrigin,
      gitUrl,
      checkpointPath,
      pushed,
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Bootstrap stopped.'

    throw new Error(
      `${reason} Inspect ${url}. After fixing the issue, rerun bootstrap from this checkout and the same main commit.`,
      { cause: error },
    )
  }

  stdout.write(`Created ${url} and pushed main at ${revision}.\n`)
}

if (import.meta.main) {
  try {
    await bootstrap(Array.drop(argv, 2))
  } catch (error) {
    stderr.write(`${error instanceof Error ? error.message : 'Bootstrap stopped.'}\n`)
    process.exitCode = 1
  }
}
