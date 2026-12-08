import { String } from 'effect'
import { describe, expect, it } from 'vitest'
import { appName } from '../app-config'
import { actionsTarget, workerIngressIssue } from '../scripts/alchemy-target'

const prodAccount = String.repeat(32)('1')
const zoneId = String.repeat(32)('3')
const project = String.toLowerCase(appName)
const stage = 'pr-123'
const domain = 'app.example.test'

const production = {
  GITHUB_REPOSITORY: `example-org/${project}`,
  GITHUB_REPOSITORY_ID: '612',
  GITHUB_REPOSITORY_OWNER: 'example-org',
  ALCHEMY_STAGE: 'prod',
  CLOUDFLARE_ACCOUNT_ID: prodAccount,
  AFFECT_CONVEX_TEAM_ID: '12',
  AFFECT_CLOUDFLARE_ZONE: 'example.test',
  AFFECT_CLOUDFLARE_ZONE_ID: zoneId,
}

const preview = {
  ...production,
  ALCHEMY_STAGE: stage,
  AFFECT_WORKERS_SUBDOMAIN: 'Preview-Account',
}

const target = (env: NodeJS.ProcessEnv, hostname = domain) =>
  actionsTarget({ env, domain: hostname })

describe(actionsTarget, () => {
  it('binds production to the existing GitHub repository and approved hostname zone', () => {
    expect(target(production, domain)).toMatchObject({
      production: true,
      repository: production.GITHUB_REPOSITORY,
      repositoryId: '612',
      worker: project,
      hostname: domain,
      mailDomain: `mail.${domain}`,
      routing: { kind: 'custom', zone: 'example.test', zoneId },
    })
  })

  it.each(['', 'https://app.example.test', 'another.test', 'example.test.other.test'])(
    'rejects production hostname %s',
    (hostname) => {
      expect(() => target(production, hostname)).toThrow('appDomain')
    },
  )

  it('rejects a checkout whose app name does not match the repository', () => {
    expect(() => target({ ...production, GITHUB_REPOSITORY: 'example-org/other' }, domain)).toThrow(
      'app name slug',
    )
  })

  it.each([
    { GITHUB_REPOSITORY_ID: '' },
    { CLOUDFLARE_ACCOUNT_ID: 'invalid' },
    { AFFECT_CONVEX_TEAM_ID: 'x' },
    { ALCHEMY_STAGE: 'pr-0' },
  ])('rejects invalid target identity %j', (overrides) => {
    expect(() => target({ ...production, ...overrides }, domain)).toThrow('target')
  })

  it('isolates a PR stage and Access policy in the shared account and team', () => {
    expect(target(preview, domain)).toMatchObject({
      production: false,
      worker: `${project}-${stage}`,
      hostname: `${project}-${stage}.preview-account.workers.dev`,
      routing: { kind: 'workers.dev', subdomain: 'preview-account' },
      previewAccess: { kind: 'cloudflare' },
    })
    expect(target({ ...preview, AFFECT_PREVIEW_EMAILS: 'dev@example.test' }, domain)).toMatchObject(
      {
        previewAccess: { kind: 'email', emails: ['dev@example.test'] },
      },
    )
  })

  it('rejects invalid Access recipients before planning', () => {
    expect(() => target({ ...preview, AFFECT_PREVIEW_EMAILS: '*' }, domain)).toThrow(
      'AFFECT_ACCESS_EMAILS',
    )
  })
})

describe(workerIngressIssue, () => {
  const flags = { enabled: false, previews_enabled: false }
  const prodTarget = target(production, domain)
  const pullTarget = target(preview, domain)

  it('accepts existing intended routes', () => {
    expect(
      workerIngressIssue({
        target: prodTarget,
        workersDev: flags,
        domains: [{ hostname: domain }],
      }),
    ).toBeNull()
    expect(
      workerIngressIssue({
        target: pullTarget,
        workersDev: { ...flags, enabled: true },
        domains: [],
      }),
    ).toBeNull()
  })

  it('refuses to change a Worker hostname', () => {
    expect(
      workerIngressIssue({
        target: prodTarget,
        workersDev: flags,
        domains: [{ hostname: 'old.example.test' }],
      }),
    ).toContain('Retire the existing production hostname')
    expect(
      workerIngressIssue({
        target: prodTarget,
        workersDev: { ...flags, enabled: true },
        domains: [],
      }),
    ).toContain('Retire the existing production hostname')
  })

  it('rejects alternate version URLs for Access-protected previews', () => {
    expect(
      workerIngressIssue({
        target: pullTarget,
        workersDev: { ...flags, previews_enabled: true },
        domains: [],
      }),
    ).toContain('Disable existing alternate preview URLs')
  })
})
