import { Array, String } from 'effect'
import { describe, expect, it } from 'vitest'
import alchemy from '../.github/workflows/alchemy.yml?raw'
import workflow from '../.github/workflows/check.yml?raw'

const [checks, production = '', preview = '', close = ''] = String.split(
  workflow,
  /^ {2}(?:deploy|deploy-preview|destroy-preview):$/mu,
)

const expression = (body: string) => `\${{ ${body} }}`

const matches = (source: string, pattern: RegExp) =>
  Array.map(Array.fromIterable(String.matchAll(pattern)(source)), ([value]) => String.trim(value))

const mappedSecrets = (job: string) => matches(job, /(?<=secrets\.)\w+/gu)

describe('Alchemy workflow', () => {
  it.each([
    ['PRODUCTION', production, 'prod'],
    ['PREVIEW', preview, `pr-${expression('github.event.number')}`],
  ] as const)(
    'passes only checked %s keys through an explicit runnerless call',
    (stage, job, stageName) => {
      const expected = Array.map(Array.range(0, 15), (index) => {
        const key = `fromJSON(needs.check.outputs.keys)[${index}]`
        const slot = String.padStart(2, '0')(`${index}`)
        const lookup = `needs.check.outputs.keys && ${key} && secrets[format('APP_${stage}_{0}', ${key})] || ''`

        return `APP_SECRET_${slot}: ${expression(lookup)}`
      })

      expect(job).toContain(`stage: ${stageName}`)
      expect(job).toMatch(/needs: check.*uses: \.\/\.github\/workflows\/alchemy\.yml.*secrets:/su)
      expect(job).not.toMatch(/runs-on:|steps:|secrets: inherit/u)
      expect(job).toContain(`keys: ${expression('needs.check.outputs.keys')}`)
      expect(matches(job, /^ +APP_SECRET_\d+: .*$/gmu)).toStrictEqual(expected)
    },
  )

  it('keeps dynamic secret references out of runner jobs and uses static callee IDs', () => {
    expect(checks).not.toMatch(/\bsecrets\b/u)
    expect(alchemy).not.toMatch(/secrets\[|toJSON\(secrets/iu)
    expect(workflow).not.toMatch(/toJSON\(secrets|secrets:\s*inherit/iu)
    expect(matches(alchemy, /^ +APP_SECRET_\d+: \$.*$/gmu)).toStrictEqual(
      Array.map(Array.range(0, 15), (index) => {
        const slot = `APP_SECRET_${String.padStart(2, '0')(`${index}`)}`

        return `${slot}: ${expression(`secrets.${slot}`)}`
      }),
    )
  })

  it('selects provisioning and runtime secrets by role without legacy fallbacks', () => {
    const providers = ['ALCHEMY_CLOUDFLARE_API_TOKEN', 'ALCHEMY_CONVEX_ACCESS_TOKEN']

    expect(mappedSecrets(production)).toStrictEqual([
      ...providers,
      'APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN',
      'ALCHEMY_GITHUB_ADMIN_TOKEN',
      'AFFECT_PRODUCTION_APP_SECRETS',
    ])
    expect(mappedSecrets(preview)).toStrictEqual([
      ...providers,
      'ALCHEMY_ACCESS_EMAILS',
      'AFFECT_PREVIEW_APP_SECRETS',
    ])
    expect(mappedSecrets(close)).toStrictEqual(providers)

    const email = 'APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN'
    expect(production).toContain(`${email}: ${expression(`secrets.${email}`)}`)
    expect(matches(alchemy, /^ +.*CLOUDFLARE_EMAIL_TOKEN.*$/gmu)).toStrictEqual([
      `${email}:`,
      `${email}: ${expression(`inputs.stage == 'prod' && secrets.${email} || ''`)}`,
    ])

    for (const name of [...providers, 'ALCHEMY_ACCESS_EMAILS']) {
      expect(alchemy).toContain(`${name}: ${expression(`secrets.${name}`)}`)
    }
  })

  it('maps only the selected account and optional app variables', () => {
    expect(close).toContain("vars.ALCHEMY_CLOUDFLARE_ACCOUNT_ID != ''")
    expect(alchemy).toContain(
      `ALCHEMY_CLOUDFLARE_ACCOUNT_ID: ${expression('vars.ALCHEMY_CLOUDFLARE_ACCOUNT_ID')}`,
    )

    expect(alchemy).toContain(`EMAIL_FROM_NAME: ${expression('vars.EMAIL_FROM_NAME')}`)

    for (const key of ['HOST', 'KEY']) {
      expect(alchemy).toContain(
        `POSTHOG_${key}: ${expression(`vars[format('{0}_POSTHOG_${key}', inputs.stage == 'prod' && 'PRODUCTION' || 'PREVIEW')]`)}`,
      )
    }

    expect(alchemy).not.toMatch(
      /vars\.AFFECT_|secrets\.(?:CLOUDFLARE_API_TOKEN|CONVEX_ACCESS_TOKEN|AFFECT_(?!LEGACY_CONFIG))/u,
    )
  })

  it('keeps both deployment actions on the guarded native CLI', () => {
    expect(matches(alchemy, /^ +run: bunx --no-install alchemy .*$/gmu)).toStrictEqual([
      'run: bunx --no-install alchemy deploy --no-input --yes --env-file /dev/null --stage "$ALCHEMY_STAGE"',
      'run: bunx --no-install alchemy destroy --no-input --yes --env-file /dev/null --stage "$ALCHEMY_STAGE"',
    ])
  })

  it('isolates repository administration after input validation and before deployment', () => {
    const [validate, repo = '', deploy = ''] = String.split(
      alchemy,
      /^ {2}(?:repository|deploy):$/mu,
    )

    expect(validate).toContain('run: bun --no-env-file alchemy.run.ts deploy')
    expect(repo).toMatch(
      /needs: production-inputs.*steps:.*ALCHEMY_GITHUB_ADMIN_TOKEN.*--method PUT.*--method PATCH/su,
    )
    expect(repo).not.toMatch(/checkout|setup-bun|bun(?:x)? /u)
    expect(deploy).toMatch(
      /needs: repository.*inputs\.stage != 'prod' \|\| needs\.repository\.outputs\.configured == 'true'/su,
    )
    expect(deploy).not.toContain('ALCHEMY_GITHUB_ADMIN_TOKEN')
  })

  it('selects only the current PR visibility variable and excludes production credentials', () => {
    expect(alchemy).toContain(
      `PUBLIC_PREVIEW: ${expression("inputs.stage != 'prod' && vars[format('PUBLIC_PREVIEW_PR_{0}', github.event.number)] || ''")}`,
    )
    expect(preview).not.toMatch(/PRODUCTION|ADMIN_TOKEN|EMAIL_TOKEN/u)
  })

  it('allows an app to close a human-authored preview without letting it deploy one', () => {
    expect(close).toContain("github.event.pull_request.user.type == 'User'")
    expect(close).not.toMatch(/github\.(?:event\.sender|actor|triggering_actor)/u)
    expect(preview).toContain("github.event.sender.type == 'User'")
    expect(preview).toContain("!endsWith(github.actor, '[bot]')")
    expect(preview).toContain("!endsWith(github.triggering_actor, '[bot]')")
  })

  it('uses the default branch and shared queue for trusted closes without app secrets', () => {
    expect(checks).toMatch(
      /pull_request_target:.*branches: \[main\].*types: \[closed\].*if: github\.event_name != 'pull_request_target'/su,
    )
    expect(alchemy).toContain(`ref: ${expression('github.sha')}`)
    expect(close).toContain('github.event.pull_request.head.repo.id == github.event.repository.id')
    expect(close).toMatch(/concurrency: \*preview-queue.*destroy: true/su)
  })

  it('checks trusted deployment configuration before installing or destroying a preview', () => {
    const deploy = String.split(alchemy, /^ {2}deploy:$/mu)[1] ?? ''

    expect(deploy).toMatch(
      /\*checkout-main.*id: close.*if: inputs\.destroy.*appDomain.*\*install/su,
    )
    expect(deploy).toMatch(
      /name: Destroy closed preview\s+if: steps\.close\.outputs\.configured == 'true'/u,
    )
  })
})
