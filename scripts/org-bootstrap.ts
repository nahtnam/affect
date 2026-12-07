import { spawnSync } from 'node:child_process'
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

  if (Array.contains(remotes, 'origin')) {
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

  const entry = runGit(['ls-tree', revision, '--', 'app-config.ts'], invalidConfig).toString()

  if (!/^100(?:644|755) blob [a-f\d]{40}\tapp-config\.ts\n$/u.test(entry)) {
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

  return { ...app, revision }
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

const requireNewRepository = async (endpoint: string, name: string) => {
  try {
    await github(endpoint)
  } catch (error) {
    if (Schema.is(GitHubRequestError)(error) && error.status === 404) {
      return
    }

    throw error
  }

  throw new Error(`GitHub repository ${name} already exists. Choose a new app name.`)
}

const bootstrap = async (args: string[]) => {
  const [requestedOwner, extra] = args

  if (extra !== undefined || (requestedOwner !== undefined && !Schema.is(login)(requestedOwner))) {
    throw new Error('Usage: bun run infra:bootstrap [OWNER]')
  }

  const { project, revision } = localConfig()
  const owner = await githubOwner(requestedOwner, revision)
  const repository = `${owner.login}/${project}`
  const endpoint = `repos/${repository}`
  const url = `https://github.com/${repository}`
  const gitUrl = `${url}.git`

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

  await requireNewRepository(endpoint, repository)
  const relay = await readRelay(owner.login)

  stdout.write(`Creating private ${url} from local main ${revision}.\n`)

  try {
    const response = await github(
      owner.type === 'Organization' ? `orgs/${owner.login}/repos` : 'user/repos',
      'POST',
      {
        name: project,
        private: true,
        auto_init: false,
      },
    )

    const { id: repositoryId } = readRepository(response)

    const verifyRepository = async () => {
      const current = readRepository(await github(endpoint))

      if (current.id !== repositoryId) {
        throw new Error('The GitHub repository identity changed during bootstrap.')
      }

      return current
    }

    await applyOrgRepositoryPreferences(github, response, { repository, repositoryId }, false)
    await verifyRepository()

    if (relay !== null) {
      await github(`${endpoint}/actions/variables`, 'POST', { name: relayVariable, value: relay })
    }

    const refs = runGit(
      [...gitAuth, ...remote, 'ls-remote', '--refs', 'origin'],
      'Could not verify that the new GitHub repository is empty.',
      githubEnv,
    )

    if (refs.length !== 0) {
      throw new Error('The new GitHub repository already has refs.')
    }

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

    runGit(['remote', 'add', 'origin', gitUrl], 'Could not install the new local origin.')
    runGit(
      ['remote', 'set-url', '--push', 'origin', gitUrl],
      'Could not set the new origin push URL.',
    )
    runGit(
      ['branch', '--set-upstream-to=origin/main', 'main'],
      'Could not set local main to track origin/main.',
    )
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Bootstrap stopped.'

    throw new Error(
      `${reason} Inspect ${url} before completing setup manually. Bootstrap requires a new repository.`,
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
