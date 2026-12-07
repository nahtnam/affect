import { Array, String } from 'effect'
import { describe, expect, it } from 'vitest'
import {
  bindingFingerprint,
  maxOrgDeclarationBytes,
  OrgEnvError,
  readOrgBindings,
  readOrgDeclarations,
  readOrgSecretStore,
  selectOrgBindings,
} from '../scripts/org-env'

const empty = { convex: {}, worker: {} }

const declarations = readOrgDeclarations(`{
  "APP_SHARED": { "consumers": ["convex", "worker"], "stages": ["production", "preview"] },
  "APP_CONVEX": { "consumers": ["convex"], "stages": ["production"] },
  "APP_WORKER": { "consumers": ["worker"], "stages": ["preview"] }
}`)

const secretStore = readOrgSecretStore(`{
  "APP_22_PRODUCTION_SHARED": "prod",
  "APP_22_PRODUCTION_CONVEX": "dev-test-22",
  "APP_22_PRODUCTION_WORKER": "unused",
  "APP_22_PREVIEW_SHARED": "test",
  "APP_22_PREVIEW_WORKER": " fresh\\nkey ",
  "APP_22_PREVIEW_REMOVED": false,
  "APP_23_PRODUCTION_SHARED": "other-prod",
  "APP_23_PRODUCTION_CONVEX": "dev-test-23"
}`)

describe('organization application environment', () => {
  it('selects only declared consumers for the immutable repository ID and target stage', () => {
    expect(
      selectOrgBindings({ repositoryId: 22, stage: 'prod', declarations, secretStore }),
    ).toStrictEqual({
      convex: { APP_SHARED: 'prod', APP_CONVEX: 'dev-test-22' },
      worker: { APP_SHARED: 'prod' },
    })
    expect(
      selectOrgBindings({ repositoryId: 22, stage: 'pr-72', declarations, secretStore }),
    ).toStrictEqual({
      convex: { APP_SHARED: 'test' },
      worker: { APP_SHARED: 'test', APP_WORKER: ' fresh\nkey ' },
    })
    expect(
      selectOrgBindings({ repositoryId: 23, stage: 'prod', declarations, secretStore }),
    ).toStrictEqual({
      convex: { APP_SHARED: 'other-prod', APP_CONVEX: 'dev-test-23' },
      worker: { APP_SHARED: 'other-prod' },
    })
  })

  it('fails for missing values without borrowing from another repository or stage', () => {
    expect(() =>
      selectOrgBindings({ repositoryId: 23, stage: 'pr-72', declarations, secretStore }),
    ).toThrow('Set the APP_23_PREVIEW_SHARED Actions secret in the controller repository.')
    expect(() =>
      selectOrgBindings({ repositoryId: 24, stage: 'prod', declarations, secretStore }),
    ).toThrow('Set the APP_24_PRODUCTION_SHARED Actions secret in the controller repository.')
    expect(() =>
      selectOrgBindings({ repositoryId: 22, stage: 'dev', declarations, secretStore }),
    ).toThrow('Application environment bindings require a valid deployment stage.')
  })

  it('treats missing declarations as no managed values even when values remain in the store', () => {
    expect(readOrgSecretStore(undefined)).toStrictEqual({})
    expect(readOrgSecretStore('')).toStrictEqual({})
    expect(readOrgBindings(undefined)).toStrictEqual(empty)
    expect(
      selectOrgBindings({
        repositoryId: 22,
        stage: 'prod',
        declarations: readOrgDeclarations(undefined),
        secretStore,
      }),
    ).toStrictEqual(empty)
  })

  it.each([
    '[]',
    '{"VITE_SECRET":{"consumers":["worker"],"stages":["production"]}}',
    '{"CLOUDFLARE_API_TOKEN":{"consumers":["worker"],"stages":["production"]}}',
    '{"APP_lower":{"consumers":["worker"],"stages":["production"]}}',
    '{"APP_SECRET":{"consumers":[],"stages":["production"]}}',
    '{"APP_SECRET":{"consumers":["worker","worker"],"stages":["production"]}}',
    '{"APP_SECRET":{"consumers":["worker"],"stages":["preview","preview"]}}',
    '{"APP_SECRET":{"consumers":["browser"],"stages":["production"]}}',
    '{"APP_SECRET":{"consumers":["worker"],"stages":["development"]}}',
    '{"APP_SECRET":{"consumers":["worker"],"stages":["production"],"value":"never-echo"}}',
  ])('rejects an invalid declaration with a fixed error', (raw) => {
    expect(() => readOrgDeclarations(raw)).toThrow(
      OrgEnvError.make({ message: '.affect/env.json has an invalid format.' }),
    )
  })

  it('limits UTF-8 JSON size before parsing', () => {
    const padding = String.repeat(maxOrgDeclarationBytes / 2)('é')
    expect(() => readOrgDeclarations(`{"${padding}":{}}`)).toThrow(
      '.affect/env.json exceeds its size limit.',
    )
  })

  it.each(['{"never-echo":', '[]', 'null'])(
    'rejects an invalid controller context with a fixed error',
    (raw) => {
      expect(() => readOrgSecretStore(raw)).toThrow(
        OrgEnvError.make({ message: 'Controller secret context has an invalid format.' }),
      )
    },
  )

  it('drops unrelated secrets and wrong-scope names without parsing their values', () => {
    expect(
      readOrgSecretStore(`{
      "GITHUB_TOKEN": "never-forward",
      "CLOUDFLARE_API_TOKEN": "never-forward",
      "AFFECT_APP_SECRETS": "obsolete",
      "APP_022_PREVIEW_SHARED": "wrong-id",
      "APP_22_PROD_SHARED": "wrong-stage",
      "APP_22_PREVIEW_SHARED": "selected"
    }`),
    ).toStrictEqual({ APP_22_PREVIEW_SHARED: 'selected' })
  })

  it('bounds the serialized controller context before parsing', () => {
    const oversized = String.repeat(121 * 1024)('a')

    expect(() => readOrgSecretStore(`{"APP_22_PRODUCTION_SHARED":"${oversized}"}`)).toThrow(
      'Controller secret context exceeds its size limit.',
    )
  })

  it.each(['null', 'false', '0', '{}', '""', '"  "', '"with\\u0000NUL"'])(
    'requires a nonblank string for a selected named value',
    (value) => {
      const invalid = readOrgSecretStore(`{"APP_22_PRODUCTION_SHARED":${value}}`)
      expect(() =>
        selectOrgBindings({ repositoryId: 22, stage: 'prod', declarations, secretStore: invalid }),
      ).toThrow('Set the APP_22_PRODUCTION_SHARED Actions secret in the controller repository.')
    },
  )

  it('decodes only the expected maps and application keys in the child', () => {
    expect(readOrgBindings('{"convex":{"APP_PIN":"1"},"worker":{}}')).toStrictEqual({
      convex: { APP_PIN: '1' },
      worker: {},
    })
    expect(() => readOrgBindings('{"convex":{"SITE_URL":"never-echo"},"worker":{}}')).toThrow(
      'Application environment payload has an invalid format.',
    )
    expect(() => readOrgBindings('{"convex":{"APP_PIN":1},"worker":{}}')).toThrow(
      'Application environment payload has an invalid format.',
    )
    expect(() => readOrgBindings('{"convex":{}}')).toThrow(
      'Application environment payload has an invalid format.',
    )
  })

  it.each([
    ['worker', 3000],
    ['convex', 5000],
  ] as const)('validates the %s UTF-8 value limit before binding', (consumer, characters) => {
    const value = String.repeat(characters)('é')

    expect(() =>
      selectOrgBindings({
        repositoryId: 22,
        stage: 'prod',
        declarations: readOrgDeclarations(
          `{"APP_SHARED":{"stages":["production"],"consumers":["${consumer}"]}}`,
        ),
        secretStore: readOrgSecretStore(`{"APP_22_PRODUCTION_SHARED":"${value}"}`),
      }),
    ).toThrow(`APP_SHARED exceeds the ${consumer} binding size limit.`)
  })

  it('rejects bindings that exceed the scoped runtime environment size', () => {
    const names = Array.makeBy(24, (index) => `APP_BINDING_${index}`)
    const value = String.repeat(2200)('x')

    const manifest = Array.join(
      Array.map(
        (name: string) => `"${name}":{"stages":["production"],"consumers":["convex","worker"]}`,
      )(names),
      ',',
    )

    const values = Array.join(
      Array.map((name: string) => `"APP_22_PRODUCTION_${String.slice(4)(name)}":"${value}"`)(names),
      ',',
    )

    expect(() =>
      selectOrgBindings({
        repositoryId: 22,
        stage: 'prod',
        declarations: readOrgDeclarations(`{${manifest}}`),
        secretStore: readOrgSecretStore(`{${values}}`),
      }),
    ).toThrow('Selected application bindings exceed their size limit.')
  })

  it('fingerprints ordered binding changes with a controller-held key', () => {
    const key = 'controller-key'
    const original = { convex: { APP_PIN: '1', APP_FLAG: 'true' }, worker: {} }
    const reordered = { worker: {}, convex: { APP_FLAG: 'true', APP_PIN: '1' } }
    const fingerprint = bindingFingerprint(original, key)
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/u)
    expect(bindingFingerprint(reordered, key)).toBe(fingerprint)
    expect(bindingFingerprint(original, 'another-key')).not.toBe(fingerprint)
    expect(
      bindingFingerprint({ ...original, convex: { ...original.convex, APP_PIN: '2' } }, key),
    ).not.toBe(fingerprint)
    expect(bindingFingerprint({ worker: original.convex, convex: {} }, key)).not.toBe(fingerprint)
  })

  it('fingerprints controller context without any app bindings', () => {
    const key = 'controller-key'

    expect(bindingFingerprint(empty, key, 'allowlisted@example.test')).not.toBe(
      bindingFingerprint(empty, key, ''),
    )
    expect(bindingFingerprint(empty, key, '')).toMatch(/^[a-f0-9]{64}$/u)
    expect(bindingFingerprint(empty, key)).toBeUndefined()
    expect(() => bindingFingerprint(empty, undefined, '')).toThrow(
      'Application environment fingerprint requires a secret key.',
    )
  })

  it('requires a key for app bindings with no controller context', () => {
    expect(() => bindingFingerprint({ convex: { APP_PIN: '1' }, worker: {} }, undefined)).toThrow(
      'Application environment fingerprint requires a secret key.',
    )
  })
})
