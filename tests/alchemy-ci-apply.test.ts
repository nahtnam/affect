import { Array, Schema, String } from 'effect'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { env } from 'node:process'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const engine = fileURLToPath(new URL('../scripts/alchemy-ci-apply.ts', import.meta.url))
const instances: string[] = []

const decodeSummary = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Finite)),
)

const fixture = (transition: 'safe' | 'noop' | 'replace' | 'delete' | 'pending replacement') => {
  const root = mkdtempSync(path.join(tmpdir(), 'affect-ci-engine-'))
  instances.push(root)

  symlinkSync(
    fileURLToPath(new URL('../node_modules', import.meta.url)),
    path.join(root, 'node_modules'),
  )

  writeFileSync(
    path.join(root, 'offline.ts'),
    `import { appendFileSync } from 'node:fs'
globalThis.fetch = async () => {
  appendFileSync('calls', 'network\\n')
  throw new Error('Network access is unavailable in this fixture.')
}
`,
  )

  writeFileSync(
    path.join(root, 'alchemy.run.ts'),
    `import { Resource, Stack } from 'alchemy'
import { inMemoryState } from 'alchemy/State'
import { Effect, Layer } from 'effect'
import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'

const record = (call) => appendFileSync('calls', call + '\\n')
const Fixture = Resource('Affect.Fixture')
const version = process.env.FIXTURE_TRANSITION === 'noop' ? 'new' : 'old'
const original = {
  resourceType: Fixture.Type,
  namespace: undefined,
  fqn: 'existing',
  logicalId: 'existing',
  instanceId: 'existing-instance',
  providerVersion: 0,
  status: 'created',
  downstream: [],
  bindings: [],
  props: { version },
  attr: { version },
}

const transition = process.env.FIXTURE_TRANSITION
const existing = transition === 'pending replacement' ? {
  ...original,
  status: 'replaced',
  instanceId: 'replacement-instance',
  deleteFirst: false,
  old: original,
} : original
const providers = Layer.succeed(Fixture.Provider, {
  list: () => Effect.succeed([]),
  diff: () => Effect.succeed(transition === 'replace' ? { action: 'replace' } : undefined),
  reconcile: ({ id, news }) => Effect.sync(() => {
    record('reconcile ' + id)
    return news
  }),
  delete: ({ id }) => Effect.sync(() => record('delete ' + id)),
})
const resources = transition === 'noop'
  ? { existing, new: { ...original, fqn: 'new', logicalId: 'new', instanceId: 'new-instance' } }
  : { existing }

export default Stack('preview-fixture', {
  providers,
  state: inMemoryState({ 'preview-fixture': { 'pr-12': resources, prod: resources } }),
}, Effect.gen(function* () {
  if (process.env.AFFECT_NATIVE_DOTENV_SENTINEL !== undefined) {
    throw new Error('The native CLI loaded a repository dotenv file.')
  }
  const child = spawnSync(process.execPath, [
    '-e',
    'if (process.env.AFFECT_NATIVE_DOTENV_SENTINEL !== undefined) process.exit(1)',
  ])
  if (child.status !== 0) {
    throw new Error('A provider subprocess loaded a repository dotenv file.')
  }
  record('evaluate stack')
  yield* Fixture('new', { version: 'new' })
  if (transition !== 'delete') yield* Fixture('existing', { version: 'new' })
}))
`,
  )

  writeFileSync(
    path.join(root, 'inspect-plan.ts'),
    `import * as Alchemist from 'alchemy/Alchemist'
import { Effect } from 'effect'
import stack from './alchemy.run.ts'

const plan = await Effect.runPromise(Alchemist.plan({
  stack,
  stage: 'pr-12',
  envFile: '/dev/null',
  operation: 'deploy',
}).pipe(Effect.provide(Alchemist.layer()), Effect.scoped))

console.log(JSON.stringify(plan.summary))
`,
  )

  const calls = path.join(root, 'calls')

  const run = (args: string[], settings?: NodeJS.ProcessEnv) => {
    rmSync(calls, { force: true })

    return spawnSync('bun', ['--no-env-file', ...args], {
      cwd: root,
      env: {
        HOME: root,
        PATH: env['PATH'],
        CI: 'true',
        GITHUB_ACTIONS: 'true',
        GITHUB_REF: 'refs/pull/12/merge',
        GITHUB_EVENT_NAME: 'pull_request',
        BUN_OPTIONS: '--no-env-file',
        ALCHEMY_STAGE: 'pr-12',
        ALCHEMY_TELEMETRY_DISABLED: '1',
        FIXTURE_TRANSITION: transition,
        ...settings,
      },
      encoding: 'utf-8',
      timeout: 10_000,
    })
  }

  return {
    calls: () =>
      existsSync(calls) ? String.split(String.trim(readFileSync(calls, 'utf-8')), '\n') : [],
    run: (entry = engine, settings?: NodeJS.ProcessEnv) =>
      run(['--preload', './offline.ts', entry], settings),
    runNativePlan: () => {
      mkdirSync(path.join(root, '.alchemy'))
      writeFileSync(
        path.join(root, '.alchemy', 'version-check.json'),
        `{"checkedAt":${Date.now()}}`,
      )
      writeFileSync(path.join(root, '.env'), 'AFFECT_NATIVE_DOTENV_SENTINEL=unexpected\n')

      return run(['./node_modules/.bin/alchemy', 'plan', '--env-file', '/dev/null'])
    },
  }
}

describe('Alchemy Actions apply', () => {
  afterEach(() => {
    for (const instance of instances.splice(0)) {
      rmSync(instance, { force: true, recursive: true })
    }
  })

  it('resolves the native CLI stage without loading repository dotenv files', () => {
    const current = fixture('safe')
    const result = current.runNativePlan()

    expect({ status: result.status, stderr: result.stderr }).toStrictEqual({
      status: 0,
      stderr: '',
    })
    expect(result.stdout).toContain('Plan · pr-12')
    expect(current.calls()).toStrictEqual(['evaluate stack'])
  })

  it('applies a preview plan with a create and an update after evaluating the stack once', () => {
    const current = fixture('safe')
    const result = current.run()

    expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toStrictEqual({
      status: 0,
      stdout: 'Deployment plan: 1 create, 1 update, 0 unchanged.\n',
      stderr: '',
    })
    expect(Array.sort(current.calls(), String.Order)).toStrictEqual([
      'evaluate stack',
      'reconcile existing',
      'reconcile new',
    ])
  })

  it('accepts production from a push to main', () => {
    const current = fixture('safe')

    const result = current.run(engine, {
      ALCHEMY_STAGE: 'prod',
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF: 'refs/heads/main',
    })

    expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toStrictEqual({
      status: 0,
      stdout: 'Deployment plan: 1 create, 1 update, 0 unchanged.\n',
      stderr: '',
    })
  })

  it('does not reconcile an unchanged stage', () => {
    const current = fixture('noop')
    const result = current.run()

    expect({ status: result.status, stdout: result.stdout }).toStrictEqual({
      status: 0,
      stdout: 'Deployment plan: 0 create, 0 update, 2 unchanged.\n',
    })
    expect(current.calls()).toStrictEqual(['evaluate stack'])
  })

  it.each([
    { ALCHEMY_STAGE: 'prod' },
    { GITHUB_EVENT_NAME: 'workflow_dispatch' },
    { ALCHEMY_STAGE: 'pr-34' },
    { GITHUB_REF: 'refs/heads/topic' },
    { GITHUB_ACTIONS: undefined },
  ])('rejects ineligible events or refs before evaluating the stack: %j', (settings) => {
    const current = fixture('safe')

    expect(current.run(engine, settings).status).toBe(1)
    expect(current.calls()).toStrictEqual([])
  })

  it.each([
    ['replace', { replace: 1 }],
    ['delete', { delete: 1 }],
    ['pending replacement', { update: 1, replace: 0, delete: 0 }],
  ] as const)('blocks the entire preview plan for %s', (transition, summary) => {
    const current = fixture(transition)
    const inspection = current.run('./inspect-plan.ts')

    expect({ status: inspection.status, stderr: inspection.stderr }).toStrictEqual({
      status: 0,
      stderr: '',
    })
    expect(decodeSummary(inspection.stdout)).toMatchObject({ create: 1, ...summary })

    const result = current.run()

    expect({ status: result.status, stdout: result.stdout }).toStrictEqual({
      status: 1,
      stdout: '',
    })
    expect(result.stderr).toContain('Trusted apply failed.')
    expect(current.calls()).toStrictEqual(['evaluate stack'])
  })
})
