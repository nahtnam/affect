import { String } from 'effect'
import { describe, expect, it } from 'vitest'
import { alchemyPreviewEmails, alchemyTarget, workerIngressIssue } from '../scripts/alchemy-target'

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

const targetFor = (overrides: NodeJS.ProcessEnv = {}, stage = 'pr-123') =>
  alchemyTarget({
    project: 'my-app',
    stage,
    env: { ...settings, ...overrides },
  })

describe('Alchemy Worker ingress', () => {
  const flags = { enabled: false, previews_enabled: false }

  const issue = (
    target: ReturnType<typeof targetFor>,
    workersDev = flags,
    domains: Parameters<typeof workerIngressIssue>[0]['domains'] = [],
  ) => workerIngressIssue({ target, workersDev, domains })

  it('accepts fresh production Workers and unchanged production hostnames', () => {
    const custom = targetFor({}, 'prod')
    const workersDev = targetFor({ AFFECT_PRODUCTION_HOST: 'workers.dev' }, 'prod')

    expect(issue(custom)).toBeNull()
    expect(issue(custom, flags, [{ hostname: 'my-app.example.com' }])).toBeNull()
    expect(issue(workersDev)).toBeNull()
    expect(issue(workersDev, { ...flags, enabled: true })).toBeNull()
  })

  it('blocks replacing a production hostname in either direction', () => {
    const custom = targetFor({}, 'prod')
    const workersDev = targetFor({ AFFECT_PRODUCTION_HOST: 'workers.dev' }, 'prod')

    expect(issue(custom, { ...flags, enabled: true })).toContain(
      'Retire the existing production hostname',
    )
    expect(issue(workersDev, flags, [{ hostname: 'my-app.example.com' }])).toContain(
      'Retire the existing production hostname',
    )
  })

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
  it.each([undefined, 'custom'])('uses the custom production zone with selector %s', (host) => {
    expect(targetFor({ AFFECT_PRODUCTION_HOST: host }, 'prod')).toMatchObject({
      production: true,
      repository: 'example-org/my-app',
      worker: 'my-app',
      hostname: 'my-app.example.com',
      origin: 'https://my-app.example.com',
      mailDomain: 'mail.my-app.example.com',
      mailZone: {
        zone: settings.AFFECT_CLOUDFLARE_ZONE,
        zoneId: settings.AFFECT_CLOUDFLARE_ZONE_ID,
      },
      routing: {
        kind: 'custom',
        zone: settings.AFFECT_CLOUDFLARE_ZONE,
        zoneId: settings.AFFECT_CLOUDFLARE_ZONE_ID,
      },
      previewAccess: undefined,
    })
  })

  it('accepts workers.dev for the production site and derives email from the configured zone', () => {
    expect(targetFor({ AFFECT_PRODUCTION_HOST: 'workers.dev' }, 'prod')).toMatchObject({
      production: true,
      worker: 'my-app',
      hostname: 'my-app.example-account.workers.dev',
      origin: 'https://my-app.example-account.workers.dev',
      mailDomain: 'mail.my-app.example.com',
      mailZone: {
        zone: settings.AFFECT_CLOUDFLARE_ZONE,
        zoneId: settings.AFFECT_CLOUDFLARE_ZONE_ID,
      },
      routing: { kind: 'workers.dev', subdomain: 'example-account' },
      previewAccess: undefined,
    })
  })

  it.each(['AFFECT_CLOUDFLARE_ZONE', 'AFFECT_CLOUDFLARE_ZONE_ID'])(
    'requires %s for production email with a workers.dev site',
    (key) => {
      expect(() =>
        targetFor({ AFFECT_PRODUCTION_HOST: 'workers.dev', [key]: undefined }, 'prod'),
      ).toThrow(key)
    },
  )

  it('rejects an unknown production host selector', () => {
    expect(() => targetFor({ AFFECT_PRODUCTION_HOST: 'example.com' }, 'prod')).toThrow(
      'AFFECT_PRODUCTION_HOST',
    )
  })

  it('requires a workers.dev account label when it is selected for production', () => {
    expect(() =>
      targetFor({ AFFECT_PRODUCTION_HOST: 'workers.dev', AFFECT_WORKERS_SUBDOMAIN: ' ' }, 'prod'),
    ).toThrow('AFFECT_WORKERS_SUBDOMAIN')
  })

  it('defaults to workers.dev and Cloudflare Access even with an ambient zone', () => {
    expect(alchemyTarget({ project: 'my-app', stage: 'pr-123', env: settings })).toMatchObject({
      production: false,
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
