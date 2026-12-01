import { Array, Option, String } from 'effect'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { env as processEnv } from 'node:process'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { withAlchemyLocks } from '../scripts/alchemy-lock'

const launcher = fileURLToPath(new URL('../scripts/alchemy-deploy.ts', import.meta.url))
const revision = String.repeat(40)('a')
const accountId = String.repeat(32)('b')
const zoneId = String.repeat(32)('c')
const instances: string[] = []

const fixture = ({ freshRepository = false }: { freshRepository?: boolean } = {}) => {
  const root = mkdtempSync(path.join(tmpdir(), 'affect-launcher-'))
  instances.push(root)
  const bin = path.join(root, 'bin')
  const config = path.join(root, '.config', 'affect')
  const calls = path.join(root, 'calls')
  mkdirSync(bin)
  mkdirSync(path.join(config, 'connections'), { recursive: true })
  mkdirSync(path.join(config, 'projects', 'affect'), { recursive: true })

  const connectionSettings = [
    'AFFECT_GITHUB_OWNER=test-org',
    `CLOUDFLARE_ACCOUNT_ID=${accountId}`,
    'AFFECT_CONVEX_TEAM_ID=123',
    'CONVEX_ACCESS_TOKEN=fixture-team-token',
    'AFFECT_WORKERS_SUBDOMAIN=test-account',
    'AFFECT_PREVIEW_ACCESS=public',
    'AFFECT_CLOUDFLARE_ZONE=example.test',
    `AFFECT_CLOUDFLARE_ZONE_ID=${zoneId}`,
  ]

  const values =
    'AFFECT_PREVIEW_EMAIL_FROM=robot@example.test\nAFFECT_PREVIEW_EMAIL_TOKEN=fixture-mail-token\n'

  writeFileSync(
    path.join(config, 'connections', 'default.env'),
    Array.join(connectionSettings, '\n'),
    {
      mode: 0o600,
    },
  )
  writeFileSync(path.join(config, 'projects', 'affect', 'preview.env'), values, { mode: 0o600 })
  writeFileSync(path.join(root, 'package.json'), '{"scripts":{"alchemy":"bun mock.ts"}}')

  const mock = `#!/usr/bin/env bun
import { appendFileSync, existsSync } from 'node:fs'
import { basename } from 'node:path'
const invocation = basename(process.argv[1])
const args = process.argv.slice(2)
appendFileSync('calls', invocation + ' ' + args.join(' ') + '\\n')
if (invocation === 'git') {
  if (args[0] === 'rev-parse') console.log('${revision}')
  if (args[0] === 'config' && !${freshRepository}) console.log('git@github.com:test-org/affect.git')
  if (args.includes('push') && existsSync('fail-push')) process.exit(7)
} else if (invocation === 'gh') {
  if (args[0] === 'auth') console.log('fixture-github-token')
  if (args.includes('user')) console.log('test-org')
  if (args.includes('repos/test-org/affect/pulls/12')) {
    console.log('open\\t${revision}\\ttest-org/affect\\ttest-org/affect')
  }
  if (args.some((arg) => arg.includes('/check.yml/runs'))) {
    console.log('${revision}\\tpush\\tcompleted\\tsuccess')
  }
  if (args.includes('repos/test-org/affect')) {
    if (${freshRepository} && !existsSync('repo-provisioned')) {
      console.error('HTTP 404')
      process.exit(1)
    }
    console.log('true\\tProvisioned by Affect Alchemy')
  }
} else {
  if (process.env.VITE_UNDECLARED) process.exit(2)
  if (args.includes('prod')) {
    if (process.env.GITHUB_TOKEN !== 'fixture-github-token') process.exit(3)
    if (process.env.AFFECT_PREVIEW_EMAIL_TOKEN) process.exit(4)
    appendFileSync('repo-provisioned', '')
  } else {
    if (process.env.GITHUB_TOKEN) process.exit(3)
    if (process.env.AFFECT_PREVIEW_EMAIL_FROM !== 'robot@example.test') process.exit(4)
    if (process.env.AFFECT_PREVIEW_EMAIL_TOKEN !== 'fixture-mail-token') process.exit(4)
  }
  if (args.includes('plan') && (args.includes('--yes') || process.env.CI !== 'true')) process.exit(5)
  if (existsSync('fail-apply')) process.exit(6)
}
`

  for (const file of [path.join(bin, 'git'), path.join(bin, 'gh'), path.join(root, 'mock.ts')]) {
    writeFileSync(file, mock, { mode: 0o700 })
  }

  return {
    root,
    config,
    calls: () => (existsSync(calls) ? readFileSync(calls, 'utf-8') : ''),
    run: (args: string[], env: NodeJS.ProcessEnv = {}) =>
      spawnSync('bun', ['--no-env-file', launcher, ...args], {
        cwd: root,
        env: { HOME: root, PATH: `${bin}:${processEnv['PATH']}`, ...env },
        encoding: 'utf-8',
      }),
  }
}

describe('Alchemy launcher', () => {
  afterEach(() => {
    for (const instance of instances.splice(0)) {
      rmSync(instance, { force: true, recursive: true })
    }
  })

  it('validates the staged values before running Git or Alchemy', () => {
    const current = fixture()
    writeFileSync(
      path.join(current.config, 'projects', 'affect', 'preview.env'),
      'AFFECT_POSTHOG_KEY=partial-value\n',
    )

    const result = current.run(['pr-12'])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Set both AFFECT_POSTHOG_HOST and AFFECT_POSTHOG_KEY')
    expect(result.stderr).not.toContain('partial-value')
    expect(current.calls()).toBe('')
  })

  it('plans the configured project from reusable connection and stage files', () => {
    const current = fixture()
    const result = current.run(['--plan', 'pr-12'], { VITE_UNDECLARED: 'private-fixture' })

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('GitHub test-org/affect')
    expect(current.calls()).toContain('git status --porcelain --untracked-files=all')
    expect(current.calls()).toContain('mock.ts plan --stage pr-12 --env-file /dev/null')
    expect(current.calls()).not.toContain('push ')
  })

  it('rejects a project typo before contacting GitHub', () => {
    const current = fixture()

    const result = current.run(['afect', 'prod'], {
      AFFECT_CLOUDFLARE_ZONE: 'example.test',
      AFFECT_CLOUDFLARE_ZONE_ID: zoneId,
    })

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('The project slug must match app-config.ts')
    expect(current.calls()).toBe('')
  })

  it('releases both local locks after an interrupted provider command and allows retry', () => {
    const current = fixture()
    const failure = path.join(current.root, 'fail-apply')
    writeFileSync(failure, '')

    expect(current.run(['pr-12']).status).toBe(1)
    rmSync(failure)

    const retry = current.run(['pr-12'])
    expect(retry.status).toBe(0)
    expect(
      Option.getOrUndefined(String.match(/mock\.ts deploy --stage pr-12 --yes/gu)(current.calls())),
    ).toHaveLength(2)
  })

  it('rejects another process in the same Convex team before any command', () => {
    const current = fixture()
    const directory = path.join(current.config, 'deploy-locks')

    withAlchemyLocks({
      directory,
      target: { accountId: zoneId, teamId: '123' },
      run: () => {
        const result = current.run(['pr-12'])
        expect(result.status).toBe(1)
        expect(result.stderr).toContain('Another local Alchemy run holds')
        expect(current.calls()).toBe('')
      },
    })
    expect(current.run(['pr-12']).status).toBe(0)
  })

  it('retries a failed initial Git push against the same empty provisioned repository', () => {
    const current = fixture({ freshRepository: true })
    const failure = path.join(current.root, 'fail-push')
    writeFileSync(failure, '')

    expect(current.run(['prod']).status).toBe(1)
    rmSync(failure)

    const retry = current.run(['prod'])
    expect(retry.status).toBe(0)
    expect(current.calls()).toContain('ls-remote https://github.com/test-org/affect.git')
    expect(
      Option.getOrUndefined(
        String.match(/push --force-with-lease=refs\/heads\/main:/gu)(current.calls()),
      ),
    ).toHaveLength(2)
    expect(current.calls()).toContain('remote add origin https://github.com/test-org/affect.git')
  })
})
