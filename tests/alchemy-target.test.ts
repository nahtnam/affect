import { String } from 'effect'
import { describe, expect, it } from 'vitest'
import {
  alchemyPreviewEmails,
  alchemyTarget,
  configuredAlchemyProject,
  previewIngressIssue,
} from '../scripts/alchemy-target'

const baseSettings = {
  AFFECT_GITHUB_OWNER: 'example-org',
  CLOUDFLARE_ACCOUNT_ID: String.repeat(32)('2'),
  AFFECT_CONVEX_TEAM_ID: '123',
}

const settings = {
  ...baseSettings,
  AFFECT_CLOUDFLARE_ZONE: 'example.com',
  AFFECT_CLOUDFLARE_ZONE_ID: String.repeat(32)('1'),
  AFFECT_WORKERS_SUBDOMAIN: 'example-account',
}

const targetFor = (overrides: NodeJS.ProcessEnv = {}) => {
  const target = alchemyTarget({
    project: 'my-app',
    stage: 'pr-123',
    env: { ...settings, ...overrides },
  })

  if (target.production) {
    throw new Error('Expected a preview target.')
  }

  return target
}

describe('Alchemy preview ingress', () => {
  const flags = { enabled: false, previews_enabled: false }

  const issue = (
    target: ReturnType<typeof targetFor>,
    workersDev = flags,
    domains: Parameters<typeof previewIngressIssue>[0]['domains'] = [],
  ) => previewIngressIssue({ target, workersDev, domains })

  it('accepts a fresh Worker or an unchanged expected stable workers.dev route', () => {
    const target = targetFor()

    expect(issue(target)).toBeNull()
    expect(issue(target, { ...flags, enabled: true })).toBeNull()
  })

  it('requires the old custom hostname to be retired before switching routes', () => {
    const oldDomain = { hostname: 'my-app-pr-123.example.com' }

    expect(issue(targetFor(), flags, [oldDomain])).toContain('Retire the existing preview hostname')
    expect(issue(targetFor({ AFFECT_PREVIEW_ACCESS: 'public' }), flags, [oldDomain])).toContain(
      'Retire the existing preview hostname',
    )
    expect(issue(targetFor({ AFFECT_PREVIEW_HOST: 'custom' }), flags, [oldDomain])).toBeNull()
  })

  it('requires the old workers.dev hostname to be retired before moving to a custom domain', () => {
    const target = targetFor({ AFFECT_PREVIEW_HOST: 'custom' })

    expect(issue(target, { ...flags, enabled: true })).toContain(
      'Retire the existing preview hostname',
    )
  })

  it('blocks existing version URLs before an Access-protected upload', () => {
    expect(issue(targetFor(), { ...flags, previews_enabled: true })).toContain(
      'Disable existing alternate preview URLs',
    )
    expect(
      issue(targetFor({ AFFECT_PREVIEW_HOST: 'custom' }), flags, [
        { hostname: 'my-app-pr-123.example.com', previews_enabled: true },
      ]),
    ).toContain('Disable existing alternate preview URLs')
  })
})

describe('Alchemy deployment target', () => {
  it('derives the production destinations from the project slug', () => {
    expect(alchemyTarget({ project: 'my-app', stage: 'prod', env: settings })).toMatchObject({
      production: true,
      rehearsal: false,
      repository: 'example-org/my-app',
      worker: 'my-app',
      hostname: 'my-app.example.com',
      origin: 'https://my-app.example.com',
      mailDomain: 'mail.my-app.example.com',
      routing: {
        kind: 'custom',
        zone: settings.AFFECT_CLOUDFLARE_ZONE,
        zoneId: settings.AFFECT_CLOUDFLARE_ZONE_ID,
      },
      previewAccess: undefined,
    })
  })

  it('requires a zone and ID for production even with a workers.dev subdomain', () => {
    expect(() =>
      alchemyTarget({
        project: 'my-app',
        stage: 'prod',
        env: { ...baseSettings, AFFECT_WORKERS_SUBDOMAIN: 'example-account' },
      }),
    ).toThrow('AFFECT_CLOUDFLARE_ZONE')
  })

  it('defaults to workers.dev and Cloudflare Access even with an ambient zone', () => {
    expect(alchemyTarget({ project: 'my-app', stage: 'pr-123', env: settings })).toMatchObject({
      production: false,
      rehearsal: false,
      repository: 'example-org/my-app',
      worker: 'my-app-pr-123',
      hostname: 'my-app-pr-123.example-account.workers.dev',
      origin: 'https://my-app-pr-123.example-account.workers.dev',
      routing: { kind: 'workers.dev', subdomain: 'example-account' },
      mailDomain: undefined,
      previewAccess: { kind: 'cloudflare', emails: [] },
    })
  })

  it.each([
    undefined,
    '',
    'https://account.workers.dev',
    'account.workers.dev',
    '-account',
    'account-',
    'account_name',
    'Kelvin',
    String.repeat(64)('a'),
  ])('rejects a missing or invalid workers.dev label %s', (subdomain) => {
    expect(() =>
      alchemyTarget({
        project: 'my-app',
        stage: 'pr-123',
        env: { ...settings, AFFECT_WORKERS_SUBDOMAIN: subdomain },
      }),
    ).toThrow('AFFECT_WORKERS_SUBDOMAIN')
  })

  it('also accepts selecting workers.dev explicitly and canonicalizes the label', () => {
    expect(
      alchemyTarget({
        project: 'my-app',
        stage: 'pr-123',
        env: {
          ...baseSettings,
          AFFECT_PREVIEW_HOST: 'workers.dev',
          AFFECT_WORKERS_SUBDOMAIN: 'Example-Account',
        },
      }),
    ).toMatchObject({
      origin: 'https://my-app-pr-123.example-account.workers.dev',
      routing: { kind: 'workers.dev', subdomain: 'example-account' },
    })
  })

  it('uses the configured zone when custom preview routing is selected', () => {
    expect(
      alchemyTarget({
        project: 'my-app',
        stage: 'pr-123',
        env: { ...settings, AFFECT_PREVIEW_HOST: 'custom', AFFECT_WORKERS_SUBDOMAIN: undefined },
      }),
    ).toMatchObject({
      origin: 'https://my-app-pr-123.example.com',
      routing: {
        kind: 'custom',
        zone: settings.AFFECT_CLOUDFLARE_ZONE,
        zoneId: settings.AFFECT_CLOUDFLARE_ZONE_ID,
      },
    })
  })

  it.each(['AFFECT_CLOUDFLARE_ZONE', 'AFFECT_CLOUDFLARE_ZONE_ID'])(
    'requires %s for custom preview routing',
    (key) => {
      expect(() =>
        alchemyTarget({
          project: 'my-app',
          stage: 'pr-123',
          env: { ...settings, AFFECT_PREVIEW_HOST: 'custom', [key]: undefined },
        }),
      ).toThrow(key)
    },
  )

  it('rejects an unknown preview host selector', () => {
    expect(() =>
      alchemyTarget({
        project: 'my-app',
        stage: 'pr-123',
        env: { ...settings, AFFECT_PREVIEW_HOST: 'example.com' },
      }),
    ).toThrow('AFFECT_PREVIEW_HOST')
  })

  it('binds a rehearsal to its source repository and derives resources from its own project slug', () => {
    expect(
      alchemyTarget({
        project: 'my-app-rehearsal',
        stage: 'pr-123',
        env: {
          ...baseSettings,
          AFFECT_WORKERS_SUBDOMAIN: 'example-account',
          AFFECT_REHEARSAL_REPOSITORY: 'Example-Org/My-App',
        },
      }),
    ).toMatchObject({
      production: false,
      rehearsal: true,
      repository: 'Example-Org/My-App',
      worker: 'my-app-rehearsal-pr-123',
      origin: 'https://my-app-rehearsal-pr-123.example-account.workers.dev',
      previewAccess: { kind: 'cloudflare', emails: [] },
    })
  })

  it.each([
    { project: 'my-app-rehearsal', stage: 'prod' },
    { project: 'my-app', stage: 'pr-123' },
    { project: configuredAlchemyProject(), stage: 'pr-123' },
  ])('rejects a rehearsal with $project at $stage', ({ project, stage }) => {
    expect(() =>
      alchemyTarget({
        project,
        stage,
        env: { ...settings, AFFECT_REHEARSAL_REPOSITORY: 'example-org/My-App' },
      }),
    ).toThrow('A rehearsal requires a preview stage and a slug distinct')
  })

  it.each([
    '',
    'other-org/my-app',
    'https://github.com/example-org/my-app',
    'example-org/my-app/',
    'example-org/..',
    'example-org/my app',
  ])('rejects an invalid or different-owner rehearsal repository %s', (repository) => {
    expect(() =>
      alchemyTarget({
        project: 'my-app-rehearsal',
        stage: 'pr-123',
        env: { ...settings, AFFECT_REHEARSAL_REPOSITORY: repository },
      }),
    ).toThrow('AFFECT_REHEARSAL_REPOSITORY')
  })

  it.each(['../other', 'MixedCase', 'my-app-pr-123', String.repeat(41)('a')])(
    'rejects invalid or reserved project slug %s',
    (name) => {
      expect(() => alchemyTarget({ project: name, stage: 'prod', env: settings })).toThrow(
        'Invalid project slug',
      )
    },
  )

  it('rejects an ambiguous stage and missing account binding', () => {
    expect(() => alchemyTarget({ project: 'my-app', stage: 'production', env: settings })).toThrow(
      'Invalid project slug',
    )
    expect(() =>
      alchemyTarget({
        project: 'my-app',
        stage: 'prod',
        env: { ...settings, CLOUDFLARE_ACCOUNT_ID: '' },
      }),
    ).toThrow('Invalid project slug')
  })
})

describe('Alchemy preview access', () => {
  it.each([undefined, 'email'])('uses the full allowlist for preview access %s', (access) => {
    expect(
      alchemyTarget({
        project: 'my-app',
        stage: 'pr-123',
        env: {
          ...settings,
          AFFECT_PREVIEW_ACCESS: access,
          AFFECT_PREVIEW_EMAILS: 'a@example.com, b+test@example.com',
        },
      }).previewAccess,
    ).toStrictEqual({ kind: 'email', emails: ['a@example.com', 'b+test@example.com'] })
  })

  it.each([undefined, '', 'a@example.com, *@example.com'])(
    'requires a complete allowlist in email mode for %s',
    (emails) => {
      expect(() =>
        alchemyTarget({
          project: 'my-app',
          stage: 'pr-123',
          env: { ...settings, AFFECT_PREVIEW_ACCESS: 'email', AFFECT_PREVIEW_EMAILS: emails },
        }),
      ).toThrow('AFFECT_PREVIEW_EMAILS')
    },
  )

  it('requires a complete legacy allowlist when it supplies the access mode', () => {
    expect(() =>
      alchemyTarget({
        project: 'my-app',
        stage: 'pr-123',
        env: { ...settings, AFFECT_PREVIEW_EMAILS: '' },
      }),
    ).toThrow('AFFECT_PREVIEW_EMAILS')
  })

  it('retains a narrower allowlist when Cloudflare access is selected explicitly', () => {
    expect(
      alchemyTarget({
        project: 'my-app',
        stage: 'pr-123',
        env: {
          ...settings,
          AFFECT_PREVIEW_ACCESS: 'cloudflare',
          AFFECT_PREVIEW_EMAILS: 'a@example.com',
        },
      }).previewAccess,
    ).toStrictEqual({ kind: 'cloudflare', emails: ['a@example.com'] })
  })

  it('requires full addresses when access is restricted to a Cloudflare allowlist', () => {
    expect(() =>
      alchemyTarget({
        project: 'my-app',
        stage: 'pr-123',
        env: {
          ...settings,
          AFFECT_PREVIEW_ACCESS: 'cloudflare',
          AFFECT_PREVIEW_EMAILS: '*@example.com',
        },
      }),
    ).toThrow('AFFECT_PREVIEW_EMAILS')
  })

  it('honors explicit public access independently of stale allowlist settings', () => {
    expect(
      alchemyTarget({
        project: 'my-app',
        stage: 'pr-123',
        env: {
          ...settings,
          AFFECT_PREVIEW_ACCESS: 'public',
          AFFECT_PREVIEW_EMAILS: 'stale-address',
        },
      }).previewAccess,
    ).toStrictEqual({ kind: 'public' })
  })

  it('rejects an unknown access selector', () => {
    expect(() =>
      alchemyTarget({
        project: 'my-app',
        stage: 'pr-123',
        env: { ...settings, AFFECT_PREVIEW_ACCESS: 'open' },
      }),
    ).toThrow('AFFECT_PREVIEW_ACCESS')
  })

  it('accepts a comma-separated list of full addresses', () => {
    expect(alchemyPreviewEmails('a@example.com, b+test@example.com')).toStrictEqual([
      'a@example.com',
      'b+test@example.com',
    ])
  })

  it.each([undefined, '', '@example.com', '*@example.com', 'a@example.com,'])(
    'rejects incomplete preview access rules %s',
    (addresses) => {
      expect(() => alchemyPreviewEmails(addresses)).toThrow('AFFECT_PREVIEW_EMAILS')
    },
  )
})
