import { spawnSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { argv, env, execPath, loadEnvFile, stderr, stdout } from 'node:process'
import { Array, Option, Record, Schema, String, pipe } from 'effect'

import { alchemyTarget } from './alchemy-target'

const convexTeamToken = Schema.Struct({ type: Schema.Literal('teamToken'), teamId: Schema.Int })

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

  const gitHubApi = spawnSync(
    'gh',
    ['api', '--hostname', 'github.com', `repos/${target.repository}`, '--silent'],
    { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] },
  )

  if (gitHubApi.status !== 0) {
    if (target.production && String.includes('HTTP 404')(gitHubApi.stderr ?? '')) {
      return { repositoryUrl, seedRepository: true, hasOrigin: origin !== '' }
    }

    throw new Error('Unable to verify the target GitHub repository with gh.')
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

const verifyTeam = async (teamId: string, token: string) => {
  const response = await fetch('https://api.convex.dev/v1/token_details', {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  })

  const credential = response.ok
    ? Schema.decodeUnknownOption(convexTeamToken)(await response.json())
    : undefined

  if (credential?._tag !== 'Some' || credential.value.teamId.toString() !== teamId) {
    throw new Error('Convex did not confirm the configured team for this token.')
  }
}

const main = async () => {
  const [project, stage = 'prod', extra] = argv.slice(2)

  if (project === undefined || extra !== undefined) {
    throw new Error('Usage: bun run infra:deploy <project-slug> [prod|pr-123]')
  }

  const configFile = '.env.alchemy.local'

  if (statSync(configFile, { throwIfNoEntry: false }) !== undefined) {
    loadEnvFile(configFile)
  }

  const target = alchemyTarget({ project, stage, env })
  const convexToken = String.trim(env['CONVEX_ACCESS_TOKEN'] ?? '')

  if (convexToken === '') {
    throw new Error('Set CONVEX_ACCESS_TOKEN to a token for the intended Convex team.')
  }

  if (git(['status', '--porcelain'], true) !== '') {
    throw new Error('Deploy from a clean checkout so the deployed code matches a commit.')
  }

  const revision = git(['rev-parse', 'HEAD'], true)
  const { repositoryUrl, seedRepository, hasOrigin } = checkRepository(target, revision)

  await verifyTeam(target.teamId, convexToken)

  stdout.write(
    `GitHub ${target.repository}, Cloudflare account ${target.accountId} zone ${target.zone}, Convex team ${target.teamId} project ${target.project}, stage ${stage}, revision ${revision}.\n`,
  )

  // Ignore ambient local-development Vite values during infrastructure builds.
  const deployEnv = pipe(
    Record.toEntries(env),
    Array.filter(([name]) => !String.startsWith('VITE_')(name)),
    Record.fromEntries,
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
        ...deployEnv,
        AFFECT_PROJECT_NAME: project,
        AFFECT_ALCHEMY_STAGE: stage,
        CONVEX_ACCESS_TOKEN: convexToken,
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
  await main()
} catch (error) {
  stderr.write(`${error instanceof Error ? error.message : 'Affect deployment failed.'}\n`)
  process.exitCode = 1
}
