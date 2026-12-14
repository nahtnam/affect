import { execFileSync } from 'node:child_process'
import { Option, Order, Record, Schema, String } from 'effect'
import { contains, every, filter, findFirstIndex, fromIterable, map, sort } from 'effect/Array'
import { describe, expect, it } from 'vitest'
import workflowSource from '../.github/workflows/check.yml?raw'
import { appEnv } from '../app-env'
import { appEnvEntries } from '../scripts/app-env-schema'

const envSchema = Schema.Record(Schema.String, Schema.String)

const job = Schema.Struct({
  if: Schema.optional(Schema.String),
  needs: Schema.optional(Schema.String),
  steps: Schema.Array(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      run: Schema.optional(Schema.String),
      uses: Schema.optional(Schema.String),
      if: Schema.optional(Schema.String),
      id: Schema.optional(Schema.String),
      env: Schema.optional(envSchema),
    }),
  ),
})

const workflowSchema = Schema.fromJsonString(
  Schema.Struct({
    concurrency: Schema.Struct({ group: Schema.String, queue: Schema.String }),
    jobs: Schema.Struct({
      check: job,
      'production-inputs': job,
      repository: job,
      deploy: job,
      'deploy-preview': job,
      'destroy-preview': job,
    }),
  }),
)

const workflow = Schema.decodeSync(workflowSchema)(
  execFileSync(
    'bun',
    ['--no-env-file', '-e', 'console.log(JSON.stringify(Bun.YAML.parse(await Bun.stdin.text())))'],
    { input: workflowSource, encoding: 'utf-8' },
  ),
)

const {
  check,
  repository,
  deploy,
  'deploy-preview': preview,
  'destroy-preview': close,
} = workflow.jobs

const validate = workflow.jobs['production-inputs']

const expression = (name: string) => `\${{ secrets.${name} }}`
const providerSecrets = ['ALCHEMY_CLOUDFLARE_API_TOKEN', 'ALCHEMY_CONVEX_ACCESS_TOKEN']
const email = 'APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN'

const stringify = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const secretRefs = (runner: typeof check) =>
  map(fromIterable(String.matchAll(/secrets\.(?<secret>\w+)/gu)(stringify(runner))), (match) =>
    Option.getOrThrow(Option.fromNullishOr(match.groups?.['secret'])),
  )

describe('Alchemy workflow', () => {
  it('runs checks without secret references', () => {
    expect(secretRefs(check)).toStrictEqual([])
    expect(workflowSource).not.toMatch(/toJSON\(secrets|secrets\[|secrets:\s*inherit/iu)
  })

  it('validates and deploys with the same production mappings', () => {
    expect(validate.needs).toBe('check')
    expect(validate.if).toContain("github.event_name == 'push'")
    expect(validate.steps.at(-1)?.run).toMatch(/^bun --no-env-file alchemy\.run\.ts deploy\b/u)
    expect(deploy.steps.at(-1)?.env).toStrictEqual(validate.steps.at(-1)?.env)
    expect(deploy.steps.at(-1)?.run).toMatch(/^bunx --no-install alchemy deploy\b/u)
  })

  it.each([
    ['production', deploy, [email, 'AFFECT_PRODUCTION_APP_SECRETS']],
    ['preview', preview, ['ALCHEMY_ACCESS_EMAILS', 'AFFECT_PREVIEW_APP_SECRETS']],
  ] as const)(
    'maps only named %s app inputs and its provider credentials',
    (stage, runner, extra) => {
      const env = runner.steps.at(-1)?.env ?? {}

      const custom = filter(
        Record.keys(env),
        (name) => String.startsWith('APP_')(name) && name !== email,
      )

      const declared = map(
        filter(appEnvEntries(appEnv), ([, { stages }]) => contains(stages, stage)),
        ([name]) => name,
      )

      expect(
        sort(custom, Order.String),
        `Match ${stage} mappings in check.yml to app-env.ts`,
      ).toStrictEqual(sort(declared, Order.String))

      const customSecrets = map(
        custom,
        (name) => `APP_${String.toUpperCase(stage)}_${String.slice(4)(name)}`,
      )

      expect(map(custom, (name) => env[name])).toStrictEqual(map(customSecrets, expression))
      expect(sort(secretRefs(runner), Order.String)).toStrictEqual(
        sort([...providerSecrets, ...extra, ...customSecrets], Order.String),
      )
    },
  )

  it('keeps GitHub administration on its own checkout-free runner', () => {
    expect(repository.needs).toBe('production-inputs')
    expect(every(repository.steps, (step) => step.uses === undefined)).toBeTruthy()
    expect(secretRefs(repository)).toStrictEqual(['ALCHEMY_GITHUB_ADMIN_TOKEN'])
    expect(deploy.needs).toBe('repository')
  })

  it('requires a current same-repository writer before handing provider tokens to a preview', () => {
    expect(preview.needs).toBe('check')
    expect(preview.if).toContain("github.event_name == 'pull_request'")
    expect(preview.if).toContain(
      'github.event.pull_request.head.repo.id == github.event.repository.id',
    )
    expect(preview.steps[0]?.run).toMatch(
      /\.head\.sha == \$head.*collaborators\/\$login\/permission/su,
    )
    expect(preview.steps.at(-1)?.if).toBe("steps.target.outputs.current == 'true'")
  })

  it('queues trusted closes with their previews and skips checks-only provisioning', () => {
    expect(workflow.concurrency.queue).toBe('max')
    expect(workflow.concurrency.group).toContain(
      "format('affect-preview-{0}', github.event.pull_request.number)",
    )
    expect(close.if).toContain("github.event_name == 'pull_request_target'")
    const configuration = findFirstIndex(close.steps, (step) => step.id === 'target')

    const install = findFirstIndex(close.steps, (step) =>
      String.startsWith('bun install')(step.run ?? ''),
    )

    expect(Option.getOrThrow(configuration)).toBeLessThan(Option.getOrThrow(install))
    expect(close.steps.at(-1)?.if).toBe("steps.target.outputs.current == 'true'")
  })

  it('runs native destruction with only the stage provider tokens', () => {
    expect(secretRefs(close)).toStrictEqual(providerSecrets)
    expect(close.steps.at(-1)?.run).toMatch(/^bunx --no-install alchemy destroy\b/u)
    expect(close.steps.at(-1)?.env?.['ALCHEMY_STAGE']).toBe(`pr-\${{ github.event.number }}`)
  })
})
