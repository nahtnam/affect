import { String } from 'effect'
import { describe, expect, it } from 'vitest'
import { alchemyTarget } from '../scripts/alchemy-target'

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
      repository: 'example-org/my-app',
      worker: 'my-app',
      origin: 'https://my-app.example.com',
      mailDomain: 'mail.my-app.example.com',
    })
  })

  it('keeps a preview on its own host while reusing project identities', () => {
    expect(alchemyTarget({ project: 'my-app', stage: 'pr-123', env: settings })).toMatchObject({
      production: false,
      repository: 'example-org/my-app',
      worker: 'my-app-pr-123',
      origin: 'https://my-app-pr-123.example.com',
      mailDomain: 'mail.my-app.example.com',
    })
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
