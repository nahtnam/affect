import { Buffer } from 'node:buffer'
import { Option, Schema } from 'effect'
import type { OrgRepositoryHint } from './org-source'

const Repository = Schema.Struct({
  repository: Schema.String.check(
    Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/u),
  ),
  repositoryId: Schema.Int.check(
    Schema.isGreaterThan(0),
    Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
  ),
})

const Encode = Schema.encodeOption(Schema.fromJsonString(Repository))

const Decode = Schema.decodeUnknownOption(Schema.fromJsonString(Repository), {
  onExcessProperty: 'error',
})

const eventKey = (secret: string) => {
  if (secret.length < 24 || secret.length > 512) {
    throw new Error('The deployment event credential has an invalid length.')
  }

  return crypto.subtle
    .importKey('raw', new TextEncoder().encode(secret), 'HKDF', false, ['deriveKey'])
    .then((material) =>
      crypto.subtle.deriveKey(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: new Uint8Array(0),
          info: new TextEncoder().encode('affect-deployment-event-v1'),
        },
        material,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      ),
    )
}

export const sealOrgEvent = async (hint: OrgRepositoryHint, secret: string, anchor: string) => {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const encoder = new TextEncoder()

  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(anchor) },
    await eventKey(secret),
    encoder.encode(Option.getOrThrow(Encode(hint))),
  )

  return Buffer.concat([iv, new Uint8Array(encrypted)]).toString('base64url')
}

export const openOrgEvent = async (
  envelope: string,
  secret: string,
  anchor: string,
): Promise<OrgRepositoryHint> => {
  if (!/^[A-Za-z0-9_-]{39,512}$/u.test(envelope)) {
    throw new Error('Invalid deployment event envelope.')
  }

  const buffer = Uint8Array.from(Buffer.from(envelope, 'base64url'))

  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: buffer.subarray(0, 12),
      additionalData: new TextEncoder().encode(anchor),
    },
    await eventKey(secret),
    buffer.subarray(12),
  )

  return Option.getOrThrow(Decode(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)))
}
