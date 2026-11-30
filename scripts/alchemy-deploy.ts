import { spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { argv, env, execPath, stderr, stdout } from 'node:process'
import { Array, Option, Record, String, pipe } from 'effect'
import { parseEnv } from 'node:util'

import { alchemyTarget, isAlchemyEmailAddress } from './alchemy-target'

const configKeys = [
  'AFFECT_GITHUB_OWNER',
  'AFFECT_CLOUDFLARE_ZONE',
  'AFFECT_CLOUDFLARE_ZONE_ID',
  'AFFECT_CONVEX_TEAM_ID',
  'AFFECT_REHEARSAL_REPOSITORY',
  'AFFECT_PREVIEW_HOST',
  'AFFECT_WORKERS_SUBDOMAIN',
  'AFFECT_PREVIEW_ACCESS',
  'AFFECT_PREVIEW_EMAILS',
  'AFFECT_EMAIL_FROM_NAME',
  'AFFECT_POSTHOG_HOST',
  'AFFECT_POSTHOG_KEY',
  'ALCHEMY_PROFILE',
  'CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_API_TOKEN',
  'CONVEX_ACCESS_TOKEN',
] as const

const rehearsalEmailKeys = ['AFFECT_REHEARSAL_EMAIL_FROM', 'AFFECT_REHEARSAL_EMAIL_TOKEN'] as const

const config = () => {
  const path = '.env.alchemy.local'

  const file =
    statSync(path, { throwIfNoEntry: false }) === undefined
      ? {}
      : parseEnv(readFileSync(path, 'utf-8'))

  return (keys: readonly string[]) =>
    Record.fromEntries(Array.map((key: string) => [key, file[key] ?? env[key]] as const)(keys))
}

const gitHubAuth = ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential']

const git = (args: string[], capture = false) => {
  const result = spawnSync('git', args, {
    encoding: 'utf-8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  })

  if (result.status !== 0) {
    throw new Error(`Git ${args[0]} failed. Check the repository, checkout, and GitHub sign-in.`)
  }

  return String.trim(result.stdout ?? '')
}

const gh = (args: string[]) =>
  spawnSync('gh', args, {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })

const githubIdentity = (owner: string) => {
  const token = gh(['auth', 'token', '--hostname', 'github.com'])
  const login = gh(['api', '--hostname', 'github.com', 'user', '--jq', '.login'])

  if (token.status !== 0 || login.status !== 0) {
    throw new Error('Sign in to GitHub.com with gh before deploying.')
  }

  if (String.toLowerCase(String.trim(login.stdout)) !== String.toLowerCase(owner)) {
    const membership = gh([
      'api',
      '--hostname',
      'github.com',
      `user/memberships/orgs/${owner}`,
      '--jq',
      '.state',
    ])

    if (membership.status !== 0 || String.trim(membership.stdout) !== 'active') {
      throw new Error(
        'The GitHub identity must own the target personal account or belong to the target organization.',
      )
    }
  }

  return String.trim(token.stdout)
}

const checkRehearsal = (target: ReturnType<typeof alchemyTarget>, revision: string) => {
  const pullRequest = gh([
    'api',
    '--hostname',
    'github.com',
    `repos/${target.repository}/pulls/${String.slice(3)(target.stage)}`,
    '--jq',
    '[.state, .head.sha, (.head.repo.full_name | ascii_downcase), (.base.repo.full_name | ascii_downcase)] | @tsv',
  ])

  const repository = String.toLowerCase(target.repository)

  if (
    pullRequest.status !== 0 ||
    String.trim(pullRequest.stdout) !== `open\t${revision}\t${repository}\t${repository}`
  ) {
    throw new Error(
      'A rehearsal requires the exact head of an open pull request from the same repository.',
    )
  }

  const check = gh([
    'api',
    '--hostname',
    'github.com',
    `repos/${target.repository}/actions/workflows/check.yml/runs?head_sha=${revision}&event=push&per_page=1`,
    '--jq',
    '.workflow_runs[0] | [.head_sha, .event, .status, .conclusion] | @tsv',
  ])

  if (check.status !== 0 || String.trim(check.stdout) !== `${revision}\tpush\tcompleted\tsuccess`) {
    throw new Error(
      'A rehearsal requires a successful GitHub Actions check.yml push run for the exact head.',
    )
  }
}

const checkRepository = (target: ReturnType<typeof alchemyTarget>, revision: string) => {
  const repositoryUrl = `https://github.com/${target.repository}.git`

  const originResult = spawnSync('git', ['config', '--get', 'remote.origin.url'], {
    encoding: 'utf-8',
  })

  const origin = String.toLowerCase(String.trim(originResult.stdout ?? ''))

  const sameRepository = Array.some(
    [
      repositoryUrl,
      String.replace(/\.git$/u, '')(repositoryUrl),
      `git@github.com:${target.repository}.git`,
      `git@github.com:${target.repository}`,
    ],
    (url) => String.toLowerCase(url) === origin,
  )

  if (!target.production && !sameRepository) {
    throw new Error('Deploy previews from their own GitHub checkout.')
  }

  if (target.rehearsal) {
    checkRehearsal(target, revision)

    return { repositoryUrl, seedRepository: false, hasOrigin: true }
  }

  const gitHubApi = spawnSync(
    'gh',
    [
      'api',
      '--hostname',
      'github.com',
      `repos/${target.repository}`,
      '--jq',
      '[.private, .description] | @tsv',
    ],
    { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] },
  )

  if (gitHubApi.status !== 0) {
    if (target.production && String.includes('HTTP 404')(gitHubApi.stderr ?? '')) {
      return { repositoryUrl, seedRepository: true, hasOrigin: origin !== '' }
    }

    throw new Error('Unable to verify the target GitHub repository with gh.')
  }

  if (String.trim(gitHubApi.stdout) !== `true\t${target.repositoryDescription}`) {
    throw new Error(
      'The target repository already exists outside this bootstrap. Use a new slug or migrate it separately.',
    )
  }

  if (!target.production) {
    const pr = gh([
      'api',
      '--hostname',
      'github.com',
      `repos/${target.repository}/pulls/${String.slice(3)(target.stage)}`,
      '--jq',
      '.head.sha',
    ])

    if (pr.status !== 0 || String.trim(pr.stdout) !== revision) {
      throw new Error('Preview deployment requires the exact pull request head.')
    }
  }

  const upstream = git([...gitHubAuth, 'ls-remote', repositoryUrl], true)

  const mainRevision = pipe(
    String.split(upstream, '\n'),
    Array.findFirst(String.endsWith('\trefs/heads/main')),
    Option.map((ref) => String.split(ref, '\t')[0]),
    Option.getOrUndefined,
  )

  if (target.production && upstream !== '' && mainRevision !== revision) {
    throw new Error(
      'Production deploys require the exact commit on the target repository’s main branch.',
    )
  }

  return {
    repositoryUrl,
    seedRepository: target.production && upstream === '',
    hasOrigin: origin !== '',
  }
}

const main = () => {
  const [project, stage = 'prod', extra] = argv.slice(2)

  if (project === undefined || extra !== undefined) {
    throw new Error('Usage: bun run infra:deploy <project-slug> [prod|pr-123]')
  }

  const settingsFor = config()
  const settings = settingsFor(configKeys)
  const target = alchemyTarget({ project, stage, env: settings })
  const rehearsalEmail: NodeJS.ProcessEnv = target.rehearsal ? settingsFor(rehearsalEmailKeys) : {}

  if (target.rehearsal) {
    if (!isAlchemyEmailAddress(rehearsalEmail['AFFECT_REHEARSAL_EMAIL_FROM'])) {
      throw new Error('AFFECT_REHEARSAL_EMAIL_FROM must contain a full sender email address.')
    }

    if (String.trim(rehearsalEmail['AFFECT_REHEARSAL_EMAIL_TOKEN'] ?? '') === '') {
      throw new Error('AFFECT_REHEARSAL_EMAIL_TOKEN is required for a rehearsal.')
    }
  }

  const githubToken = githubIdentity(target.owner)

  const statusArgs = target.rehearsal
    ? ['status', '--porcelain', '--untracked-files=all']
    : ['status', '--porcelain']

  if (git(statusArgs, true) !== '') {
    throw new Error('Deploy from a clean checkout so the deployed code matches a commit.')
  }

  const revision = git(['rev-parse', 'HEAD'], true)
  const { repositoryUrl, seedRepository, hasOrigin } = checkRepository(target, revision)

  const route =
    target.routing.kind === 'custom'
      ? `zone ${target.routing.zone} (${target.routing.zoneId})`
      : `workers.dev subdomain ${target.routing.subdomain}`

  const access = target.production ? '' : ` with ${target.previewAccess.kind} preview access`

  stdout.write(
    `GitHub ${target.repository}, Cloudflare account ${target.accountId} ${route}, Convex team ${target.teamId} project ${target.project}, stage ${stage}, revision ${revision}. Site ${target.origin}${access}.\n`,
  )

  const result = spawnSync(
    execPath,
    [
      '--no-env-file',
      'run',
      'alchemy',
      'deploy',
      '--stage',
      stage,
      '--yes',
      '--env-file',
      '/dev/null',
    ],
    {
      env: {
        ...settings,
        PATH: env['PATH'],
        HOME: env['HOME'],
        USER: env['USER'],
        TMPDIR: env['TMPDIR'],
        ...(target.rehearsal ? rehearsalEmail : { GITHUB_TOKEN: githubToken }),
        AFFECT_PROJECT_NAME: project,
        AFFECT_ALCHEMY_STAGE: stage,
      },
      stdio: 'inherit',
    },
  )

  if (result.status !== 0) {
    throw new Error(
      'Alchemy did not finish. Inspect its result before retrying with the same stage.',
    )
  }

  if (seedRepository) {
    // Preserve the source revision and its signature. A concurrent first push must win.
    git([
      ...gitHubAuth,
      'push',
      '--force-with-lease=refs/heads/main:',
      repositoryUrl,
      `${revision}:refs/heads/main`,
    ])
  }

  if (target.production && !hasOrigin) {
    git(['remote', 'add', 'origin', repositoryUrl])
  }

  stdout.write(`Site: ${target.origin} | Source: https://github.com/${target.repository}\n`)
}

try {
  main()
} catch (error) {
  stderr.write(`${error instanceof Error ? error.message : 'Affect deployment failed.'}\n`)
  process.exitCode = 1
}
