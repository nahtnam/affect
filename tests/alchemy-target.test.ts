import { String } from 'effect'
import { describe, expect, it } from 'vitest'
import { alchemyPreviewEmails, alchemyTarget } from '../scripts/alchemy-target'

const settings = {
  AFFECT_GITHUB_OWNER: 'example-org',
  AFFECT_CLOUDFLARE_ZONE: 'example.com',
  AFFECT_CLOUDFLARE_ZONE_ID: String.repeat(32)('1'),
  CLOUDFLARE_ACCOUNT_ID: String.repeat(32)('2'),
  AFFECT_CONVEX_TEAM_ID: '123',
}

describe('Alchemy deployment target', () => {
  it('derives the production destinations from the project slug', () => {
    expect(alchemyTarget({ project: 'my-app', stage: 'prod', env: settings })).toMatchObject({
      production: true,
      rehearsal: false,
      repository: 'example-org/my-app',
      worker: 'my-app',
      origin: 'https://my-app.example.com',
      mailDomain: 'mail.my-app.example.com',
    })
  })

  it('keeps a preview on its own host while reusing project identities', () => {
    expect(alchemyTarget({ project: 'my-app', stage: 'pr-123', env: settings })).toMatchObject({
      production: false,
      rehearsal: false,
      repository: 'example-org/my-app',
      worker: 'my-app-pr-123',
      origin: 'https://my-app-pr-123.example.com',
      mailDomain: 'mail.my-app.example.com',
    })
  })

  it('binds a rehearsal to its source repository and derives resources from its own project slug', () => {
    expect(
      alchemyTarget({
        project: 'my-app-rehearsal',
        stage: 'pr-123',
        env: { ...settings, AFFECT_REHEARSAL_REPOSITORY: 'Example-Org/My-App' },
      }),
    ).toMatchObject({
      production: false,
      rehearsal: true,
      repository: 'Example-Org/My-App',
      worker: 'my-app-rehearsal-pr-123',
      origin: 'https://my-app-rehearsal-pr-123.example.com',
    })
  })

  it.each([
    { project: 'my-app-rehearsal', stage: 'prod' },
    { project: 'my-app', stage: 'pr-123' },
  ])('rejects a rehearsal with $project at $stage', ({ project, stage }) => {
    expect(() =>
      alchemyTarget({
        project,
        stage,
        env: { ...settings, AFFECT_REHEARSAL_REPOSITORY: 'example-org/My-App' },
      }),
    ).toThrow('A rehearsal requires a preview stage and a project slug distinct')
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

describe('Alchemy preview access email addresses', () => {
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
