import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { env as processEnv, execPath } from 'node:process'
import { fileURLToPath } from 'node:url'
import { Array, Option, Schema, String } from 'effect'
import { afterEach, describe, expect, it } from 'vitest'

const script = fileURLToPath(new URL('../scripts/org-bootstrap.ts', import.meta.url))
const paths: string[] = []

const app = "export const appName = 'Test App'\nexport const appDomain = 'app.example.com'\n"
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Json))
const decode = Schema.decodeSync(Schema.fromJsonString(Schema.JsonObject))

type FixtureOptions = {
  config?: string
  organization?: boolean
  defaultBranch?: string
  existing?: boolean
  refusal?: boolean
  refusalOnce?: boolean
  branchReadFailure?: boolean
  race?: boolean
  wrongRepository?: boolean
  oauthScopes?: string
  workflow?: boolean
  relay?: boolean
}

const fixture = (options: FixtureOptions = {}) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'affect-bootstrap-'))
  paths.push(directory)
  const repo = path.join(directory, 'repo')
  const server = path.join(directory, 'server.git')
  const calls = path.join(directory, 'calls.jsonl')
  const state = path.join(directory, 'state.json')
  const env = { HOME: directory, PATH: processEnv['PATH'] ?? '' }
  const realGit = String.trim(spawnSync('which', ['git'], { encoding: 'utf-8' }).stdout)

  const git = (args: string[], cwd = repo) => {
    const result = spawnSync(realGit, args, { cwd, env, encoding: 'utf-8' })

    if (result.status !== 0) {
      throw new Error(result.stderr)
    }

    return String.trim(result.stdout)
  }

  git(['init', '--initial-branch=main', repo], directory)
  git(['init', '--bare', '--initial-branch=main', server], directory)
  writeFileSync(path.join(repo, 'app-config.ts'), options.config ?? app)

  if (options.workflow === true) {
    const workflows = path.join(repo, '.github', 'workflows')
    mkdirSync(workflows, { recursive: true })
    writeFileSync(path.join(workflows, 'check.yml'), 'name: check\non: push\njobs: {}\n')
  }

  git(['add', '.'])
  git([
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.com',
    'commit',
    '-m',
    'Fixture',
  ])
  const revision = git(['rev-parse', 'HEAD'])
  const bareGit = (args: string[]) => git(['--git-dir', server, ...args], directory)

  const owner = options.organization === true ? 'example-org' : 'octocat'
  const repository = `${owner}/test-app`
  const gitUrl = `https://github.com/${repository}.git`

  const globals = encode({
    options,
    calls,
    state,
    repo,
    server,
    realGit,
    gitUrl,
    owner,
    repository,
  })

  const executables = globalThis.String.raw`#!${execPath}
const fs = require('node:fs');
const {spawnSync} = require('node:child_process');
const {options, calls, state, repo, server, realGit, gitUrl, owner, repository} = ${globals};
const args = process.argv.slice(2);
const log = (entry) => fs.appendFileSync(calls, JSON.stringify(entry) + '\n');
for (const key of ['CLOUDFLARE_API_TOKEN', 'CONVEX_ACCESS_TOKEN', 'DEPLOY_GITHUB_TOKEN', 'DOTENV_PRIVATE_KEY', 'GH_ENTERPRISE_TOKEN']) {
  if (key in process.env) process.exit(77);
}
`

  writeFileSync(
    path.join(directory, 'git'),
    globalThis.String.raw`${executables}
const network = (args.includes('ls-remote') && !args.includes('--get-url')) || args.includes('push');
if (network) {
  if (!args.includes('remote.origin.url=' + gitUrl) || !args.includes('remote.origin.pushurl=' + gitUrl)) process.exit(76);
  if (process.env.GH_TOKEN !== 'fixture-gh-token') process.exit(78);
  log({command: 'git', args});
  if (options.race && args.includes('push')) {
    const previous = spawnSync(realGit, ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '--allow-empty', '-m', 'Concurrent fixture']);
    if (previous.status !== 0) process.exit(79);
    const concurrent = spawnSync(realGit, ['-C', repo, 'push', server, 'main:main']);
    if (concurrent.status !== 0) process.exit(80);
  }
}
const nativeArgs = network ? args.map((argument) => argument.replace(gitUrl, server)) : args;
const result = spawnSync(realGit, nativeArgs, {stdio: 'inherit'});
process.exit(result.status ?? 1);
`,
    { mode: 0o700 },
  )

  writeFileSync(
    path.join(directory, 'gh'),
    globalThis.String.raw`${executables}
if (process.env.GH_TOKEN !== 'fixture-gh-token') process.exit(78);
if (args[0] !== 'api' || args[args.indexOf('--hostname') + 1] !== 'github.com' || !args.includes('--include')) process.exit(81);
const method = args[args.indexOf('--method') + 1];
const endpoint = args[args.indexOf('--method') + 2];
const body = args.includes('--input') ? JSON.parse(fs.readFileSync(0, 'utf8')) : undefined;
log({command: 'gh', method, endpoint, body});
const reply = (status, payload, scopes) => {
  const oauth = scopes === undefined ? '' : 'X-Oauth-Scopes: ' + scopes + '\r\n';
  process.stdout.write('HTTP/2.0 ' + status + ' status\nContent-Type: application/json\r\n' + oauth + '\r\n');
  if (payload !== undefined) process.stdout.write(JSON.stringify(payload));
  process.exitCode = status < 400 ? 0 : 1;
};
const user = {id: 1, login: 'octocat', type: 'User'};
const namespace = options.organization ? {id: 2, login: owner, type: 'Organization'} : user;
const workflow = {default_workflow_permissions: 'read', can_approve_pull_request_reviews: false};
const current = fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, 'utf8')) : null;
const endpointRepo = 'repos/' + repository;
if (endpoint === 'user') {
  reply(200, user, options.oauthScopes);
} else if (endpoint.toLowerCase() === 'users/' + owner) {
  reply(200, namespace);
} else if (method === 'POST' && endpoint === (options.organization ? 'orgs/' + owner + '/repos' : 'user/repos')) {
  const created = {
    id: 3, name: 'test-app', full_name: options.wrongRepository ? 'other/test-app' : repository,
    owner: namespace, private: body.private, visibility: 'private', default_branch: options.defaultBranch ?? 'main',
    archived: false, disabled: false, fork: false, has_issues: true, has_projects: true, has_wiki: true,
    allow_merge_commit: true, allow_rebase_merge: true, allow_squash_merge: true,
  };
  fs.writeFileSync(state, JSON.stringify({created, workflow}));
  reply(201, created);
} else if (endpoint === endpointRepo && method === 'GET') {
  current === null && !options.existing ? reply(404, {}) : reply(200, current?.created ?? {});
} else if (endpoint === endpointRepo && method === 'PATCH') {
  Object.assign(current.created, body);
  fs.writeFileSync(state, JSON.stringify(current));
  reply(200, current.created);
} else if (endpoint === endpointRepo + '/actions/permissions/workflow' && method === 'GET') {
  reply(200, current.workflow);
} else if (endpoint === endpointRepo + '/actions/permissions/workflow' && method === 'PUT') {
  if (options.refusal || (options.refusalOnce && !current.refused)) {
    current.refused = true;
    fs.writeFileSync(state, JSON.stringify(current));
    reply(409, {});
  } else {
    Object.assign(current.workflow, body);
    fs.writeFileSync(state, JSON.stringify(current));
    reply(204);
  }
} else if (endpoint === endpointRepo + '/branches/main' && method === 'GET') {
  const branch = spawnSync(realGit, ['--git-dir', server, 'rev-parse', '--verify', 'refs/heads/main'], {encoding: 'utf8'});
  if (options.branchReadFailure && !current.branchReadFailed) {
    current.branchReadFailed = true;
    fs.writeFileSync(state, JSON.stringify(current));
    reply(500, {});
  } else {
    branch.status === 0 ? reply(200, {name: 'main', commit: {sha: branch.stdout.trim()}}) : reply(404, {});
  }
} else if (endpoint === 'repos/' + owner + '/affect/actions/variables/AFFECT_DEPLOY_RELAY_URL' && method === 'GET') {
  options.relay ? reply(200, {value: 'https://relay.affect.workers.dev/github'}) : reply(404, {});
} else if (endpoint === endpointRepo + '/actions/variables' && method === 'POST') {
  current.variable = body;
  fs.writeFileSync(state, JSON.stringify(current));
  reply(201);
} else if (endpoint === endpointRepo + '/actions/variables/AFFECT_DEPLOY_RELAY_URL' && method === 'GET') {
  current.variable ? reply(200, current.variable) : reply(404, {});
} else {
  reply(500, {});
}
`,
    { mode: 0o700 },
  )

  const run = (...args: string[]) =>
    spawnSync('bun', ['--no-env-file', script, ...args], {
      cwd: repo,
      env: {
        ...env,
        PATH: `${directory}${path.delimiter}${env.PATH}`,
        GH_TOKEN: 'fixture-gh-token',
        GH_ENTERPRISE_TOKEN: 'fixture-secret',
        CLOUDFLARE_API_TOKEN: 'fixture-secret',
        CONVEX_ACCESS_TOKEN: 'fixture-secret',
        DEPLOY_GITHUB_TOKEN: 'fixture-secret',
        DOTENV_PRIVATE_KEY: 'fixture-secret',
      },
      encoding: 'utf-8',
    })

  const requests = () =>
    existsSync(calls)
      ? Array.map(String.split(String.trim(readFileSync(calls, 'utf-8')), '\n'), (line) =>
          decode(line),
        )
      : []

  return { bareGit, git, gitUrl, repo, repository, revision, requests, run, state }
}

describe('the private repository bootstrap command', () => {
  afterEach(() => {
    for (const directory of paths.splice(0)) {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('copies a configured public wake endpoint before pushing the first checked main', () => {
    const test = fixture({ relay: true })
    const result = test.run()
    const requests = test.requests()

    const variable = Option.getOrThrow(
      Array.findFirstIndex(
        requests,
        (call) => call['endpoint'] === `repos/${test.repository}/actions/variables`,
      ),
    )

    const push = Option.getOrThrow(
      Array.findFirstIndex<Schema.JsonObject>(
        (call) => call['command'] === 'git' && String.includes('"push"')(encode(call)),
      )(requests),
    )

    expect(result).toMatchObject({ status: 0, stderr: '' })
    expect(requests[variable]).toMatchObject({
      method: 'POST',
      body: { name: 'AFFECT_DEPLOY_RELAY_URL', value: 'https://relay.affect.workers.dev/github' },
    })
    expect(variable).toBeLessThan(push)
  })

  it('creates and configures a private repo before pushing only the checked main commit', () => {
    const test = fixture({ oauthScopes: 'repo, read:org, workflow', workflow: true })
    test.git([
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.com',
      'tag',
      '-am',
      'Fixture',
      'unpublished',
    ])
    test.git(['config', 'push.followTags', 'true'])
    const run = test.run()

    expect(run).toMatchObject({ status: 0, stderr: '' })
    expect(test.bareGit(['show-ref'])).toBe(`${test.revision} refs/heads/main`)
    expect(test.git(['remote', 'get-url', 'origin'])).toBe(test.gitUrl)
    expect(test.git(['rev-parse', '--abbrev-ref', '@{upstream}'])).toBe('origin/main')

    const gitTransportArgs = [
      '-c',
      'credential.helper=',
      '-c',
      'credential.helper=!gh auth git-credential',
      '-c',
      'http.followRedirects=false',
      '-c',
      `remote.origin.url=${test.gitUrl}`,
      '-c',
      `remote.origin.pushurl=${test.gitUrl}`,
      '-c',
      'remote.origin.fetch=refs/heads/main:refs/remotes/origin/main',
    ]

    expect(test.requests()).toStrictEqual([
      { command: 'gh', endpoint: 'user', method: 'GET' },
      { command: 'gh', endpoint: `repos/${test.repository}`, method: 'GET' },
      {
        command: 'gh',
        endpoint: 'repos/octocat/affect/actions/variables/AFFECT_DEPLOY_RELAY_URL',
        method: 'GET',
      },
      {
        command: 'gh',
        endpoint: 'user/repos',
        method: 'POST',
        body: {
          name: 'test-app',
          private: true,
          auto_init: false,
        },
      },
      { command: 'git', args: [...gitTransportArgs, 'ls-remote', '--refs', 'origin'] },
      {
        command: 'gh',
        endpoint: `repos/${test.repository}/actions/permissions/workflow`,
        method: 'GET',
      },
      {
        command: 'gh',
        endpoint: `repos/${test.repository}`,
        method: 'PATCH',
        body: {
          has_issues: false,
          has_wiki: false,
          has_projects: false,
          allow_merge_commit: false,
          allow_rebase_merge: false,
          allow_squash_merge: true,
        },
      },
      {
        command: 'gh',
        endpoint: `repos/${test.repository}/actions/permissions/workflow`,
        method: 'PUT',
        body: {
          default_workflow_permissions: 'read',
          can_approve_pull_request_reviews: true,
        },
      },
      {
        command: 'gh',
        endpoint: `repos/${test.repository}/actions/permissions/workflow`,
        method: 'GET',
      },
      { command: 'gh', endpoint: `repos/${test.repository}`, method: 'GET' },
      {
        command: 'git',
        args: [
          ...gitTransportArgs,
          'push',
          '--no-follow-tags',
          '--recurse-submodules=no',
          '--force-with-lease=refs/heads/main:',
          'origin',
          `${test.revision}:refs/heads/main`,
        ],
      },
      { command: 'gh', endpoint: `repos/${test.repository}/branches/main`, method: 'GET' },
      { command: 'gh', endpoint: `repos/${test.repository}`, method: 'GET' },
    ])
  })

  it('uses the organization create endpoint and verifies main as the default branch', () => {
    const test = fixture({ organization: true, defaultBranch: 'trunk' })
    const run = test.run('EXAMPLE-ORG')

    expect(run.stderr).toBe('')
    expect(run.status).toBe(0)
    expect(test.requests()).toContainEqual(
      expect.objectContaining({
        endpoint: 'orgs/example-org/repos',
        method: 'POST',
      }),
    )
    expect(test.requests()).toContainEqual(
      expect.objectContaining({
        endpoint: `repos/${test.repository}`,
        method: 'PATCH',
        body: { default_branch: 'main' },
      }),
    )
  })

  it.each(['origin', 'dirty worktree', 'other branch', 'URL rewrite'])(
    'refuses a conflicting %s before GitHub mutations',
    (condition) => {
      const test = fixture()

      if (condition === 'origin') {
        test.git(['remote', 'add', 'origin', test.gitUrl])
      } else if (condition === 'dirty worktree') {
        writeFileSync(path.join(test.repo, 'untracked.txt'), 'uncommitted')
      } else if (condition === 'other branch') {
        test.git(['switch', '-c', 'topic'])
      } else {
        test.git(['config', 'url.https://example.test/.insteadOf', 'https://github.com/'])
      }

      const run = test.run()
      expect(run.status).toBe(1)
      expect(run.stderr).toMatch(
        /already has an origin|commit all changes|rewrites the GitHub remote/u,
      )

      const requests =
        condition === 'URL rewrite' ? [{ command: 'gh', endpoint: 'user', method: 'GET' }] : []

      expect(test.requests()).toStrictEqual(requests)
    },
  )

  it('rejects app configuration the controller cannot discover', () => {
    const test = fixture({
      config: String.replace('app.example.com', 'https://app.example.com/')(app),
    })

    const run = test.run()

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('literal appName and appDomain exports')
    expect(test.requests()).toStrictEqual([])
  })

  it('rejects an existing destination before creation or settings changes', () => {
    const test = fixture({ existing: true })
    const run = test.run()

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('already exists')
    expect(test.requests()).toStrictEqual([
      { command: 'gh', endpoint: 'user', method: 'GET' },
      { command: 'gh', endpoint: `repos/${test.repository}`, method: 'GET' },
    ])
    expect(test.git(['remote'])).toBe('')
  })

  it('checks OAuth workflow scope before creating a repo that contains workflows', () => {
    const test = fixture({ oauthScopes: 'repo, read:org, gist', workflow: true })
    const run = test.run()

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('gh auth refresh --hostname github.com --scopes workflow')
    expect(test.requests()).toStrictEqual([{ command: 'gh', endpoint: 'user', method: 'GET' }])
  })

  it.each([
    [{ refusal: true }, 'HTTP 409'],
    [{ wrongRepository: true }, 'different application repository'],
  ] as const)(
    'stops after creation when the setting or repository identity is rejected',
    (options, diagnostic) => {
      const test = fixture(options)
      const run = test.run()

      expect(run.status).toBe(1)
      expect(run.stderr).toContain(diagnostic)
      expect(run.stderr).toContain(`Inspect https://github.com/${test.repository}`)
      expect(
        Array.some<Schema.JsonObject>(
          (call) => call['command'] === 'git' && String.includes('"push"')(encode(call)),
        )(test.requests()),
      ).toBeFalsy()
      expect(test.git(['remote'])).toBe('')
    },
  )

  it('retries the original empty repository after a settings failure without creating another', () => {
    const test = fixture({ refusalOnce: true })

    expect(test.run().stderr).toContain('HTTP 409')
    expect(test.run()).toMatchObject({ status: 0, stderr: '' })
    expect(test.bareGit(['show-ref'])).toBe(`${test.revision} refs/heads/main`)
    expect(
      Array.filter<Schema.JsonObject>((call) => call['endpoint'] === 'user/repos')(test.requests()),
    ).toHaveLength(1)
    expect(existsSync(path.join(test.repo, '.git', 'affect-bootstrap.json'))).toBeFalsy()
  })

  it('refuses a replacement with the same name before any new write', () => {
    const test = fixture({ refusalOnce: true })

    expect(test.run().status).toBe(1)
    const current = decode(readFileSync(test.state, 'utf-8'))
    const repository = Schema.decodeUnknownSync(Schema.JsonObject)(current['created'])
    writeFileSync(test.state, encode({ ...current, created: { ...repository, id: 6 } }))
    const before = test.requests().length

    expect(test.run().stderr).toContain('no longer matches')
    expect(test.requests().slice(before)).toStrictEqual([
      { command: 'gh', endpoint: 'user', method: 'GET' },
      { command: 'gh', endpoint: `repos/${test.repository}`, method: 'GET' },
      {
        command: 'gh',
        endpoint: 'repos/octocat/affect/actions/variables/AFFECT_DEPLOY_RELAY_URL',
        method: 'GET',
      },
    ])
  })

  it('finishes local tracking when the checked main already reached the original repository', () => {
    const test = fixture({ branchReadFailure: true, relay: true })

    expect(test.run().stderr).toContain('HTTP 500')
    test.git(['update-ref', '-d', 'refs/remotes/origin/main'])
    test.bareGit(['update-ref', 'refs/heads/another-branch', test.revision])

    expect(test.run()).toMatchObject({ status: 0, stderr: '' })
    expect(test.git(['rev-parse', '--abbrev-ref', '@{upstream}'])).toBe('origin/main')
    expect(
      Array.filter<Schema.JsonObject>(
        (call) => call['command'] === 'git' && String.includes('"push"')(encode(call)),
      )(test.requests()),
    ).toHaveLength(1)
  })

  it('applies the missing settings if the checked main was pushed separately after a failure', () => {
    const test = fixture({ refusalOnce: true, relay: true })

    expect(test.run().stderr).toContain('HTTP 409')
    test.git(['push', '../server.git', 'main'])

    expect(test.run()).toMatchObject({ status: 0, stderr: '' })
    const current = decode(readFileSync(test.state, 'utf-8'))

    expect(current['workflow']).toMatchObject({ can_approve_pull_request_reviews: true })
    expect(current['variable']).toMatchObject({ value: 'https://relay.affect.workers.dev/github' })
  })

  it('preserves a concurrent main created after the empty-repository check', () => {
    const test = fixture({ race: true })
    const run = test.run()

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('Could not push the checked local main')
    expect(test.bareGit(['rev-parse', 'refs/heads/main'])).not.toBe(test.revision)
    expect(test.git(['remote'])).toBe('')
  })
})
