import { Array, Option, Schema, String } from 'effect'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { env as processEnv } from 'node:process'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { withAlchemyLocks } from '../scripts/alchemy-lock'
import { configuredAlchemyProject } from '../scripts/alchemy-target'

const launcher = fileURLToPath(new URL('../scripts/alchemy-deploy.ts', import.meta.url))
const stack = fileURLToPath(new URL('../alchemy.run.ts', import.meta.url))
const configuredProject = configuredAlchemyProject()
const configuredRepository = `test-org/${configuredProject}`
const workflowPermissions = `gh api --hostname github.com repos/${configuredRepository}/actions/permissions/workflow`
const differentProject = configuredProject === 'other' ? 'another' : 'other'
const revision = String.repeat(40)('a')
const accountId = String.repeat(32)('b')
const zoneId = String.repeat(32)('c')
const instances: string[] = []

const trustedEnv = {
  GITHUB_ACTIONS: 'true',
  GITHUB_REF: 'refs/heads/main',
  GITHUB_REF_PROTECTED: 'true',
  GITHUB_REPOSITORY: configuredRepository,
}

const previewConfig = {
  AFFECT_GITHUB_OWNER: 'test-org',
  AFFECT_CONVEX_TEAM_ID: '123',
  AFFECT_WORKERS_SUBDOMAIN: 'test-account',
  AFFECT_PREVIEW_ACCESS: 'email',
  AFFECT_PREVIEW_EMAILS: 'reviewer@example.test',
  AFFECT_PREVIEW_EMAIL_FROM: 'ci@example.test',
  AFFECT_PREVIEW_EMAIL_TOKEN: 'fixture-ci-mail-token',
  AFFECT_PREVIEW_STATE_TOKEN: 'fixture-preview-state-token',
  CLOUDFLARE_ACCOUNT_ID: accountId,
  CLOUDFLARE_API_TOKEN: 'fixture-ci-cloudflare-token',
  CONVEX_ACCESS_TOKEN: 'fixture-ci-team-token',
}

const encodeAppName = Schema.encodeSync(Schema.fromJsonString(Schema.String))

const encodePreviewConfig = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
)

const readObservedEnv = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
)

const scratchDirectory = () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'affect-launcher-'))
  instances.push(directory)

  return directory
}

const machineFixture = ({
  connection = 'default',
  previewSettings = ['AFFECT_PREVIEW_ACCESS=email', 'AFFECT_PREVIEW_EMAILS=reviewer@example.test'],
}: { connection?: string; previewSettings?: string[] } = {}) => {
  const home = scratchDirectory()
  const config = path.join(home, '.config', 'affect')
  mkdirSync(path.join(config, 'connections'), { recursive: true })

  const connectionSettings = [
    'AFFECT_GITHUB_OWNER=test-org',
    `CLOUDFLARE_ACCOUNT_ID=${accountId}`,
    'CLOUDFLARE_API_TOKEN=fixture-cloudflare-token',
    'AFFECT_CONVEX_TEAM_ID=123',
    'CONVEX_ACCESS_TOKEN=fixture-team-token',
    'AFFECT_WORKERS_SUBDOMAIN=test-account',
    ...previewSettings,
    'AFFECT_CLOUDFLARE_ZONE=example.test',
    `AFFECT_CLOUDFLARE_ZONE_ID=${zoneId}`,
  ]

  writeFileSync(
    path.join(config, 'connections', `${connection}.env`),
    Array.join(connectionSettings, '\n'),
    {
      mode: 0o600,
    },
  )

  return { home, config, connection }
}

const fixture = ({
  freshRepository = false,
  machine = machineFixture(),
  app,
}: {
  freshRepository?: boolean
  machine?: ReturnType<typeof machineFixture>
  app?: { name: string; slug: string }
} = {}) => {
  const root = scratchDirectory()
  const bin = path.join(root, 'bin')
  const nativeAlchemy = path.join(root, 'node_modules', '.bin', 'alchemy')
  const { home, config, connection } = machine
  const calls = path.join(root, 'calls')
  const observedEnv = path.join(root, 'alchemy-env.json')
  const slug = app?.slug ?? configuredProject
  const stageDirectory = path.join(config, 'projects', slug)
  mkdirSync(bin)
  mkdirSync(path.dirname(nativeAlchemy), { recursive: true })
  mkdirSync(stageDirectory, { recursive: true })

  const setStage = (stage: 'production' | 'preview', values: string[]) => {
    writeFileSync(path.join(stageDirectory, `${stage}.env`), Array.join(values, '\n'), {
      mode: 0o600,
    })
  }

  setStage('preview', [
    'AFFECT_PREVIEW_EMAIL_FROM=robot@example.test',
    'AFFECT_PREVIEW_EMAIL_TOKEN=fixture-mail-token',
  ])
  let entry = launcher

  if (app !== undefined) {
    for (const relativePath of [
      'scripts/alchemy-ci.ts',
      'scripts/alchemy-deploy.ts',
      'scripts/alchemy-env.ts',
      'scripts/alchemy-lock.ts',
      'scripts/alchemy-plan-credential.ts',
      'scripts/alchemy-source.ts',
      'scripts/alchemy-target.ts',
      'convex/lib/previewEmailAddress.ts',
    ]) {
      const destination = path.join(root, relativePath)
      mkdirSync(path.dirname(destination), { recursive: true })
      copyFileSync(new URL(`../${relativePath}`, import.meta.url), destination)
    }

    symlinkSync(
      fileURLToPath(new URL('../node_modules/effect', import.meta.url)),
      path.join(root, 'node_modules', 'effect'),
    )
    writeFileSync(
      path.join(root, 'app-config.ts'),
      `export const appName = ${encodeAppName(app.name)}\n`,
    )
    entry = path.join(root, 'scripts', 'alchemy-deploy.ts')
  }

  const mock = `#!/usr/bin/env bun
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
const invocation = basename(process.argv[1])
const args = process.argv.slice(2)
appendFileSync('calls', invocation + ' ' + args.join(' ') + '\\n')
if (invocation === 'git') {
  if (args[0] === 'rev-parse') console.log('${revision}')
  if (args[0] === 'config') {
    if (existsSync('origin')) console.log(readFileSync('origin', 'utf-8'))
    else if (!${freshRepository}) console.log('git@github.com:test-org/${slug}.git')
  }
  if (args.slice(0, 3).join(' ') === 'remote add origin') writeFileSync('origin', args[3])
  if (args.includes('ls-remote') && existsSync('main-pushed')) {
    console.log('${revision}\\trefs/heads/main')
  }
  if (args.includes('push')) {
    if (existsSync('fail-push')) process.exit(7)
    writeFileSync('main-pushed', '')
  }
} else if (invocation === 'gh') {
  if (args[0] === 'auth') console.log('fixture-github-token')
  if (args.includes('user')) console.log('test-org')
  if (args.includes('repos/test-org/${slug}/pulls/12')) {
    console.log('open\\t${revision}\\ttest-org/${slug}\\ttest-org/${slug}')
  }
  if (args.some((arg) => arg.includes('/check.yml/runs'))) {
    console.log('${revision}\\tpush\\tcompleted\\tsuccess')
  }
  if (args.some((arg) => arg.includes('/contents/.github?ref=refs/heads/main'))) {
    if (existsSync('fail-lane-check')) process.exit(8)
    console.log(existsSync('ci-lane') ? 'true' : 'false')
  }
  if (args.includes('repos/test-org/${slug}')) {
    if (${freshRepository} && !existsSync('repo-provisioned')) {
      console.error('HTTP 404')
      process.exit(1)
    }
    const description = 'true\\tProvisioned by Affect Alchemy'
    const name = existsSync('wrong-repository') ? 'other-org/${slug}' : 'test-org/${slug}'
    console.log(args.some((arg) => arg.includes('.full_name')) ? name + '\\t' + description : description)
  }
  if (args.includes('repos/test-org/${slug}/actions/permissions/workflow')) {
    if (args.includes('PUT')) {
      if (existsSync('fail-permission-update')) {
        console.error('HTTP 409 fixture-permission-secret')
        process.exit(8)
      }
      if (!existsSync('ignore-permission-update')) writeFileSync('pr-approvals-enabled', '')
    } else {
      const enabled = existsSync('pr-approvals-enabled')
      const writeDefault = existsSync('write-workflow-default') ||
        (enabled && existsSync('change-workflow-default'))
      console.log(existsSync('invalid-workflow-permissions') ? 'fixture-permission-secret' : JSON.stringify({
        default_workflow_permissions: writeDefault ? 'write' : 'read',
        can_approve_pull_request_reviews: enabled,
      }))
    }
  }
} else {
  if (process.env.BUN_OPTIONS !== '--no-env-file') process.exit(10)
  if (process.env.VITE_UNDECLARED || process.env.AFFECT_PREVIEW_DEPLOY_CONFIG ||
      process.env.AFFECT_PROJECT_NAME || process.env.AFFECT_ALCHEMY_STAGE || args.includes('--stage')) process.exit(2)
  if (process.env.ALCHEMY_STAGE === 'prod') {
    if (process.env.GITHUB_TOKEN !== 'fixture-github-token') process.exit(3)
    if (process.env.AFFECT_PREVIEW_EMAIL_TOKEN) process.exit(4)
    if (args.includes('deploy')) {
      appendFileSync('repo-provisioned', '')
      if (existsSync('concurrent-push')) writeFileSync('main-pushed', '')
    }
  } else if (process.env.GITHUB_TOKEN || process.env.GH_TOKEN) process.exit(3)
  if (invocation === 'alchemy-ci-apply.ts' &&
      (process.env.CI !== 'true' || process.env.AFFECT_PREVIEW_STATE_TOKEN !== 'fixture-preview-state-token')) {
    process.exit(9)
  }
  if (args.includes('plan') && (args.includes('--yes') || process.env.CI !== 'true')) process.exit(5)
  if (existsSync('fail-apply')) process.exit(6)
  if (existsSync('hold-provider')) {
    spawn(process.execPath, ['--no-env-file', 'writer.ts'], { stdio: 'ignore' })
    const stop = (signal) => {
      writeFileSync('provider-interrupted', signal)
      if (existsSync('abrupt-provider')) process.kill(process.pid, 'SIGKILL')
      process.exit(130)
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
  }
  writeFileSync('alchemy-env.json', JSON.stringify({
    githubOwner: process.env.AFFECT_GITHUB_OWNER,
    cloudflareAccount: process.env.CLOUDFLARE_ACCOUNT_ID,
    convexTeam: process.env.AFFECT_CONVEX_TEAM_ID,
    convexToken: process.env.CONVEX_ACCESS_TOKEN,
    stage: process.env.ALCHEMY_STAGE,
    senderName: process.env.AFFECT_EMAIL_FROM_NAME,
    previewEmails: process.env.AFFECT_PREVIEW_EMAILS,
    previewSender: process.env.AFFECT_PREVIEW_EMAIL_FROM,
    previewToken: process.env.AFFECT_PREVIEW_EMAIL_TOKEN,
  }))
}
`

  mkdirSync(path.join(root, 'scripts'), { recursive: true })

  copyFileSync(new URL('../package.json', import.meta.url), path.join(root, 'package.json'))

  if (app === undefined) {
    symlinkSync(launcher, path.join(root, 'scripts', 'alchemy-deploy.ts'))
  }

  writeFileSync(
    path.join(root, 'writer.ts'),
    `import { appendFileSync, existsSync } from 'node:fs'
setInterval(() => {
  if (existsSync('release-writer')) process.exit(0)
  appendFileSync('writer-active', 'write\\n')
}, 25)
`,
  )

  for (const file of [
    path.join(bin, 'git'),
    path.join(bin, 'gh'),
    nativeAlchemy,
    path.join(root, 'scripts', 'alchemy-ci-apply.ts'),
  ]) {
    writeFileSync(file, mock, { mode: 0o700 })
  }

  const options = (env: NodeJS.ProcessEnv = {}) => ({
    cwd: root,
    env: {
      HOME: home,
      PATH: `${bin}:${processEnv['PATH']}`,
      AFFECT_CONNECTION: connection,
      ...env,
    },
  })

  return {
    root,
    config,
    setStage,
    calls: () => (existsSync(calls) ? readFileSync(calls, 'utf-8') : ''),
    observedEnv: () => readObservedEnv(readFileSync(observedEnv, 'utf-8')),
    run: (args: string[], env: NodeJS.ProcessEnv = {}) =>
      spawnSync('bun', ['--no-env-file', entry, ...args], {
        ...options(env),
        encoding: 'utf-8',
        timeout: 10_000,
      }),
    start: (args: string[], fromPackage = false) =>
      spawn(
        'bun',
        ['--no-env-file', ...(fromPackage ? ['run', 'infra:deploy'] : [entry]), ...args],
        {
          ...options(),
          detached: fromPackage,
          stdio: 'ignore',
        },
      ),
  }
}

describe('Alchemy launcher', () => {
  afterEach(() => {
    for (const instance of instances.splice(0)) {
      rmSync(instance, { force: true, recursive: true })
    }
  })

  it('rejects a stale project value when importing the stack directly', () => {
    const result = spawnSync('bun', ['--no-env-file', stack], {
      env: { PATH: processEnv['PATH'], AFFECT_PROJECT_NAME: differentProject },
      encoding: 'utf-8',
      timeout: 10_000,
    })

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('The project slug must match app-config.ts.')
  })

  it('validates the staged values before running Git or Alchemy', () => {
    const current = fixture()
    current.setStage('preview', ['AFFECT_POSTHOG_KEY=partial-value'])

    const result = current.run(['pr-12'])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Set both AFFECT_POSTHOG_HOST and AFFECT_POSTHOG_KEY')
    expect(result.stderr).not.toContain('partial-value')
    expect(current.calls()).toBe('')
  })

  it('plans the configured project from reusable connection and stage files', () => {
    const current = fixture()

    const result = current.run(['--plan', 'pr-12'], {
      VITE_UNDECLARED: 'private-fixture',
      ALCHEMY_STAGE: 'prod',
    })

    expect(result.status).toBe(0)
    expect(result.stdout).toContain(`GitHub ${configuredRepository}`)
    expect(String.split(current.calls(), '\n')).toStrictEqual(
      expect.arrayContaining([
        'git status --porcelain --untracked-files=all',
        'alchemy plan --env-file /dev/null',
      ]),
    )
    expect(current.calls()).not.toContain('push ')
    expect(current.observedEnv()).toMatchObject({
      stage: 'pr-12',
      previewEmails: 'reviewer@example.test',
      previewSender: 'robot@example.test',
      previewToken: 'fixture-mail-token',
    })
  })

  it.each(['connection', 'process'])(
    'rejects a project preview allowlist conflicting with the %s before running commands',
    (source) => {
      const current = fixture()

      const projectReviewer =
        source === 'process' ? 'reviewer@example.test' : 'project-reviewer@example.test'

      current.setStage('preview', [
        `AFFECT_PREVIEW_EMAILS=${projectReviewer}`,
        'AFFECT_PREVIEW_EMAIL_FROM=robot@example.test',
        'AFFECT_PREVIEW_EMAIL_TOKEN=fixture-mail-token',
      ])

      const result = current.run(
        ['--plan', 'pr-12'],
        source === 'process' ? { AFFECT_PREVIEW_EMAILS: 'process-reviewer@example.test' } : {},
      )

      expect(result.status).toBe(1)
      expect(result.stderr).toContain('AFFECT_PREVIEW_EMAILS')
      expect(result.stdout + result.stderr).not.toContain('@example.test')
      expect(current.calls()).toBe('')
    },
  )

  it('preserves explicit public access when the stage file contains private preview settings', () => {
    const current = fixture()
    current.setStage('preview', [
      'AFFECT_PREVIEW_EMAILS=invalid-address',
      'AFFECT_PREVIEW_EMAIL_FROM=robot@example.test',
      'AFFECT_PREVIEW_EMAIL_TOKEN=fixture-mail-token',
    ])

    const result = current.run(['--plan', 'pr-12'], { AFFECT_PREVIEW_ACCESS: 'public' })

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('with public preview access')
    expect(current.observedEnv()).not.toHaveProperty('previewSender')
    expect(current.observedEnv()).not.toHaveProperty('previewToken')
  })

  it('accepts the same preview recipients in either order during stage-file migration', () => {
    const current = fixture()
    current.setStage('preview', [
      'AFFECT_PREVIEW_EMAILS=reviewer@example.test, other@example.test',
      'AFFECT_PREVIEW_EMAIL_FROM=robot@example.test',
      'AFFECT_PREVIEW_EMAIL_TOKEN=fixture-mail-token',
    ])

    const result = current.run(['--plan', 'pr-12'], {
      AFFECT_PREVIEW_EMAILS: 'OTHER@example.test, reviewer@example.test',
    })

    expect(result.status).toBe(0)
    expect(current.observedEnv()['previewEmails']).toBe('reviewer@example.test, other@example.test')
  })

  it('fails without starting Alchemy if the configured plan connection is unavailable', () => {
    const current = fixture()

    const result = current.run(['--plan', 'pr-12'], {
      CLOUDFLARE_API_TOKEN: '',
      ALCHEMY_PROFILE: 'unavailable-fixture',
    })

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Could not resolve an existing Cloudflare bearer credential')
    expect(current.calls()).not.toContain('alchemy plan')
  })

  it('routes an opted-in preview through CI while allowing local plans', () => {
    const current = fixture()
    writeFileSync(path.join(current.root, 'ci-lane'), '')

    const blocked = current.run(['pr-12'])

    expect(blocked.status).toBe(1)
    expect(blocked.stderr).toContain('routes preview applies through trusted GitHub Actions')
    expect(current.calls()).not.toContain('alchemy deploy')

    const plan = current.run(['--plan', 'pr-12'])

    expect(plan.status).toBe(0)
    expect(current.calls()).toContain('alchemy plan')
  })

  it('blocks local preview apply if GitHub cannot verify the selected lane', () => {
    const current = fixture()
    writeFileSync(path.join(current.root, 'fail-lane-check'), '')

    const result = current.run(['pr-12'])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Could not verify the preview apply lane')
    expect(current.calls()).not.toContain('alchemy deploy')
  })

  it('runs the reviewed private preview from one CI configuration without forwarding GitHub auth', () => {
    const current = fixture()
    writeFileSync(path.join(current.root, 'ci-lane'), '')

    const deployment = current.run(['--ci', 'pr-12', revision], {
      ...trustedEnv,
      AFFECT_PREVIEW_DEPLOY_CONFIG: encodePreviewConfig(previewConfig),
      AFFECT_PREVIEW_EMAIL_FROM: 'ambient@example.test',
      CONVEX_ACCESS_TOKEN: 'ambient-team-token',
      GH_TOKEN: 'fixture-job-token',
      VITE_UNDECLARED: 'ambient-marker',
    })

    expect(deployment.status).toBe(0)
    expect(current.calls()).toContain('check.yml/runs')
    expect(current.calls()).toContain('alchemy-ci-apply.ts')
    expect(current.calls()).not.toMatch(/gh auth token|\/actions\/permissions\/workflow/u)
    expect(current.observedEnv()).toMatchObject({
      convexToken: 'fixture-ci-team-token',
      previewEmails: 'reviewer@example.test',
      previewSender: 'ci@example.test',
      previewToken: 'fixture-ci-mail-token',
      stage: 'pr-12',
    })
  })

  it('refuses a CI apply when the repository marker was removed before launch', () => {
    const current = fixture()

    const result = current.run(['--ci', 'pr-12', revision], {
      ...trustedEnv,
      AFFECT_PREVIEW_DEPLOY_CONFIG: encodePreviewConfig(previewConfig),
    })

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('The trusted CI preview lane is disabled on main')
    expect(current.calls()).not.toContain('alchemy-ci-apply.ts')
  })

  it.each([
    ['an unprotected ref', { GITHUB_REF_PROTECTED: 'false' }, {}],
    ['a non-main ref', { GITHUB_REF: 'refs/heads/topic' }, {}],
    ['a different repo', { GITHUB_REPOSITORY: `test-org/${differentProject}` }, {}],
    ['public access', {}, { AFFECT_PREVIEW_ACCESS: 'public' }],
    ['a missing state bearer', {}, { AFFECT_PREVIEW_STATE_TOKEN: '' }],
    ['a custom hostname', {}, { AFFECT_PREVIEW_HOST: 'custom' }],
    ['an alternate provider profile', {}, { ALCHEMY_PROFILE: 'external' }],
  ])('rejects %s before running Git or Alchemy', (_label, runner, overrides) => {
    const current = fixture()

    const result = current.run(['--ci', 'pr-12', revision], {
      ...trustedEnv,
      ...runner,
      AFFECT_PREVIEW_DEPLOY_CONFIG: encodePreviewConfig({ ...previewConfig, ...overrides }),
    })

    expect(result.status).toBe(1)
    expect(result.stderr).not.toContain('fixture-ci-cloudflare-token')
    expect(current.calls()).toBe('')
  })

  it('refuses a GitHub Actions apply outside the trusted preview entry point', () => {
    const current = fixture()
    const result = current.run(['prod'], trustedEnv)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('must use the trusted preview entry point')
    expect(current.calls()).toBe('')
  })

  it('refuses a reviewed SHA that differs from the checkout', () => {
    const current = fixture()

    const result = current.run(['--ci', 'pr-12', String.repeat(40)('b')], {
      ...trustedEnv,
      AFFECT_PREVIEW_DEPLOY_CONFIG: encodePreviewConfig(previewConfig),
    })

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('does not match the reviewed preview commit')
    expect(current.calls()).not.toContain('gh api')
    expect(current.calls()).not.toContain('alchemy-ci-apply.ts')
  })

  it(
    'bootstraps two configured apps from one named machine connection',
    { timeout: 30_000 },
    () => {
      const machine = machineFixture({ connection: 'shared-team', previewSettings: [] })

      const providerEnv = {
        githubOwner: 'test-org',
        cloudflareAccount: accountId,
        convexTeam: '123',
        convexToken: 'fixture-team-token',
      }

      for (const {
        app,
        productionSender,
        previewEmails,
        previewSender,
        previewAddress,
        previewToken,
      } of [
        {
          app: { name: 'North Star!', slug: 'north-star' },
          productionSender: 'North Production',
          previewEmails: 'north-reviewer@example.test',
          previewSender: 'North Preview',
          previewAddress: 'north@example.test',
          previewToken: 'fixture-north-token',
        },
        {
          app: { name: 'South & West', slug: 'south-west' },
          productionSender: 'South Production',
          previewEmails: 'south-reviewer@example.test',
          previewSender: 'South Preview',
          previewAddress: 'south@example.test',
          previewToken: 'fixture-south-token',
        },
      ]) {
        const current = fixture({ machine, app, freshRepository: true })
        const repository = `test-org/${app.slug}`
        const repositoryUrl = `https://github.com/${repository}.git`

        current.setStage('production', [
          `AFFECT_EMAIL_FROM_NAME=${productionSender}`,
          'AFFECT_GITHUB_OWNER=wrong-org',
          'AFFECT_PREVIEW_EMAILS=production-reviewer@example.test',
          'AFFECT_PREVIEW_EMAIL_TOKEN=wrong-stage-token',
        ])
        current.setStage('preview', [
          `AFFECT_EMAIL_FROM_NAME=${previewSender}`,
          `AFFECT_PREVIEW_EMAILS=${previewEmails}`,
          `AFFECT_PREVIEW_EMAIL_FROM=${previewAddress}`,
          `AFFECT_PREVIEW_EMAIL_TOKEN=${previewToken}`,
          `CLOUDFLARE_ACCOUNT_ID=${zoneId}`,
          'AFFECT_PREVIEW_HOST=custom',
          'AFFECT_PREVIEW_ACCESS=public',
        ])

        const production = current.run(['prod'])

        expect(production.stdout).toContain(
          `Site: https://${app.slug}.example.test | Source: https://github.com/${repository}`,
        )
        expect({ status: production.status, env: current.observedEnv() }).toStrictEqual({
          status: 0,
          env: {
            ...providerEnv,
            stage: 'prod',
            senderName: productionSender,
          },
        })

        const preview = current.run(['--plan', 'pr-12'])

        expect(preview.stdout).toContain(
          `Site https://${app.slug}-pr-12.test-account.workers.dev with email preview access`,
        )
        expect({
          status: preview.status,
          env: current.observedEnv(),
          dotenvFiles: Array.filter(readdirSync(current.root), String.startsWith('.env')),
        }).toStrictEqual({
          status: 0,
          env: {
            ...providerEnv,
            stage: 'pr-12',
            senderName: previewSender,
            previewEmails,
            previewSender: previewAddress,
            previewToken,
          },
          dotenvFiles: [],
        })
        expect(String.split(current.calls(), '\n')).toStrictEqual(
          expect.arrayContaining([
            expect.stringContaining(`gh api --hostname github.com repos/${repository} --jq`),
            expect.stringContaining(
              `push --force-with-lease=refs/heads/main: ${repositoryUrl} ${revision}:refs/heads/main`,
            ),
            `git remote add origin ${repositoryUrl}`,
            expect.stringContaining(
              `gh api --hostname github.com repos/${repository}/pulls/12 --jq`,
            ),
          ]),
        )
      }

      expect(readdirSync(path.join(machine.config, 'connections'))).toStrictEqual([
        'shared-team.env',
      ])
    },
  )

  it('rejects an explicit project before contacting GitHub', () => {
    const current = fixture()

    const result = current.run([configuredProject, 'pr-12'])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Usage: bun run infra:deploy <prod|pr-123>')
    expect(current.calls()).toBe('')
  })

  it('releases both local locks after a provider failure and allows retry', () => {
    const current = fixture()
    const failure = path.join(current.root, 'fail-apply')
    writeFileSync(failure, '')

    expect(current.run(['pr-12']).status).toBe(1)
    rmSync(failure)

    const retry = current.run(['pr-12'])
    expect(retry.status).toBe(0)
    expect(
      Option.getOrUndefined(String.match(/alchemy deploy --yes/gu)(current.calls())),
    ).toHaveLength(2)
  })

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)('retains both locks until the writer stops after %s', async (signal, exitCode) => {
    const current = fixture()
    const marker = (name: string) => path.join(current.root, name)
    writeFileSync(marker('hold-provider'), '')
    // Terminal Ctrl-C targets the foreground group, including the package wrapper.
    const deployment = current.start(['pr-12'], true)
    const exited = once(deployment, 'exit')

    try {
      await expect.poll(() => existsSync(marker('writer-active'))).toBe(true)

      if (signal === 'SIGINT' && deployment.pid !== undefined) {
        process.kill(-deployment.pid, signal)
      } else {
        deployment.kill(signal)
      }

      await expect.poll(() => existsSync(marker('provider-interrupted'))).toBe(true)

      const contender = current.run(['pr-12'])
      const locks = path.join(current.config, 'deploy-locks')
      expect({
        contenderStatus: contender.status,
        lockError: String.includes('Another local Alchemy run holds')(contender.stderr),
        lockCount: readdirSync(locks).length,
        launcherStatus: deployment.exitCode,
        providerReceived: readFileSync(marker('provider-interrupted'), 'utf-8'),
      }).toStrictEqual({
        contenderStatus: 1,
        lockError: true,
        lockCount: 2,
        launcherStatus: null,
        providerReceived: signal,
      })

      writeFileSync(marker('release-writer'), '')
      await expect(exited).resolves.toStrictEqual([exitCode, null])

      rmSync(marker('hold-provider'))
      expect({ locks: readdirSync(locks), retry: current.run(['pr-12']).status }).toStrictEqual({
        locks: [],
        retry: 0,
      })
    } finally {
      writeFileSync(marker('release-writer'), '')

      if (deployment.exitCode === null && deployment.signalCode === null) {
        deployment.kill('SIGKILL')
      }

      await exited
    }
  })

  it('retains both locks when the provider terminates without completing shutdown', async () => {
    const current = fixture()
    const marker = (name: string) => path.join(current.root, name)
    writeFileSync(marker('hold-provider'), '')
    writeFileSync(marker('abrupt-provider'), '')
    const deployment = current.start(['pr-12'])
    const exited = once(deployment, 'exit')

    try {
      await expect.poll(() => existsSync(marker('writer-active'))).toBe(true)
      deployment.kill('SIGTERM')
      await expect(exited).resolves.toStrictEqual([143, null])
      expect(readdirSync(path.join(current.config, 'deploy-locks'))).toHaveLength(2)
      expect(current.run(['pr-12']).stderr).toContain('Another local Alchemy run holds')
    } finally {
      writeFileSync(marker('release-writer'), '')

      if (deployment.exitCode === null && deployment.signalCode === null) {
        deployment.kill('SIGKILL')
      }

      await exited
    }
  })

  it('rejects another process in the same Convex team before any command', async () => {
    const current = fixture()
    const directory = path.join(current.config, 'deploy-locks')

    await withAlchemyLocks({
      directory,
      target: { accountId: zoneId, teamId: '123' },
      run: async () => {
        await Promise.resolve()
        const result = current.run(['pr-12'])
        expect(result.status).toBe(1)
        expect(result.stderr).toContain('Another local Alchemy run holds')
        expect(current.calls()).toBe('')
      },
    })
    expect(current.run(['pr-12']).status).toBe(0)
  })

  it.each(['read', 'write'])(
    'preserves the %s workflow default before initial push',
    (baseline) => {
      const current = fixture({ freshRepository: true })

      if (baseline === 'write') {
        writeFileSync(path.join(current.root, 'write-workflow-default'), '')
      }

      const result = current.run(['prod'])

      expect(result.status).toBe(0)
      expect(
        Array.filter(String.split(current.calls(), '\n'), (call) =>
          /alchemy deploy|permissions\/workflow|push --force-with-lease/u.test(call),
        ),
      ).toStrictEqual([
        'alchemy deploy --yes --env-file /dev/null',
        workflowPermissions,
        `${workflowPermissions} --method PUT --field can_approve_pull_request_reviews=true`,
        workflowPermissions,
        expect.stringContaining('push --force-with-lease=refs/heads/main:'),
      ])

      const previousCalls = current.calls().length
      expect(current.run(['prod']).status).toBe(0)
      const rerun = String.slice(previousCalls)(current.calls())
      expect(rerun).toContain('check.yml/runs')
      expect(rerun).not.toMatch(/permissions\/workflow|push --force-with-lease/u)
    },
  )

  it('does not configure workflow permissions when planning a new production repository', () => {
    const current = fixture({ freshRepository: true })

    expect(current.run(['--plan', 'prod']).status).toBe(0)
    expect(current.calls()).toContain('alchemy plan')
    expect(current.calls()).not.toMatch(/permissions\/workflow|push --force-with-lease/u)
  })

  it('preserves the existing production seed behavior in generic CI', () => {
    const current = fixture({ freshRepository: true })

    const result = current.run(['prod'], {
      ...previewConfig,
      AFFECT_CLOUDFLARE_ZONE: 'example.test',
      AFFECT_CLOUDFLARE_ZONE_ID: zoneId,
      CI: 'true',
    })

    expect(result.status).toBe(0)
    expect(current.calls()).toContain('push --force-with-lease=refs/heads/main:')
    expect(current.calls()).not.toContain('/actions/permissions/workflow')
  })

  it.each(['concurrent-push', 'wrong-repository'])(
    'does not configure workflow permissions after apply when the fixture has %s',
    (marker) => {
      const current = fixture({ freshRepository: true })
      writeFileSync(path.join(current.root, marker), '')

      const result = current.run(['prod'])

      expect(result.status).toBe(1)
      expect(result.stderr).toContain(
        'Could not verify the target as an empty Affect bootstrap repository',
      )
      expect(current.calls()).toContain('alchemy deploy')
      expect(current.calls()).not.toMatch(/permissions\/workflow|push --force-with-lease/u)
    },
  )

  it.each([
    ['invalid-workflow-permissions', 'Could not read'],
    ['fail-permission-update', 'Could not enable'],
    ['ignore-permission-update', 'Could not verify'],
    ['change-workflow-default', 'Could not verify'],
  ])('blocks the initial push on %s', (marker, expectedError) => {
    const current = fixture({ freshRepository: true })
    writeFileSync(path.join(current.root, marker), '')

    const result = current.run(['prod'])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`${expectedError} `)
    expect(result.stdout + result.stderr).not.toContain('fixture-permission-secret')
    expect(current.calls()).toContain(workflowPermissions)
    expect(current.calls()).not.toMatch(/push --force-with-lease|remote add origin/u)
  })

  it('retries a failed initial Git push without changing the repository permissions again', () => {
    const current = fixture({ freshRepository: true })
    const failure = path.join(current.root, 'fail-push')
    writeFileSync(failure, '')

    const failed = current.run(['prod'])
    rmSync(failure)

    const retry = current.run(['prod'])
    expect([failed.status, retry.status]).toStrictEqual([1, 0])
    expect(current.calls()).toContain(`ls-remote https://github.com/${configuredRepository}.git`)
    expect(
      Option.getOrUndefined(
        String.match(/push --force-with-lease=refs\/heads\/main:/gu)(current.calls()),
      ),
    ).toHaveLength(2)
    expect(
      Array.filter(String.split(current.calls(), '\n'), String.startsWith(workflowPermissions)),
    ).toStrictEqual([
      workflowPermissions,
      `${workflowPermissions} --method PUT --field can_approve_pull_request_reviews=true`,
      workflowPermissions,
      workflowPermissions,
    ])
    expect(current.calls()).toContain(
      `remote add origin https://github.com/${configuredRepository}.git`,
    )
  })
})
