import { createHmac } from 'node:crypto'
import { Array, Option, Order, Record, Schema, String } from 'effect'

export const maxOrgDeclarationBytes = 4096
const maxBindingJsonBytes = 96 * 1024

const Name = Schema.String.check(Schema.isMaxLength(256), Schema.isPattern(/^APP_[A-Z0-9_]+$/u))
const Consumer = Schema.Literals(['convex', 'worker'])
const Stage = Schema.Literals(['production', 'preview'])

const valueByteLimits = { convex: 8 * 1024, worker: 5000 } as const

const Declarations = Schema.Record(
  Name,
  Schema.Struct({
    consumers: Schema.Array(Consumer).check(Schema.isNonEmpty(), Schema.isUnique()),
    stages: Schema.Array(Stage).check(Schema.isNonEmpty(), Schema.isUnique()),
  }),
)

const Value = Schema.String.check(
  Schema.makeFilter((value) => String.trim(value) !== '' && !String.includes('\0')(value)),
)

const BindingValues = Schema.Record(Name, Value)
const Bindings = Schema.Struct({ convex: BindingValues, worker: BindingValues })

type OrgDeclarations = typeof Declarations.Type

export type OrgValueReader = (
  repositoryId: number,
  stage: typeof Stage.Type,
  names: readonly string[],
) => Readonly<Record<string, unknown>>

export type OrgBindings = { convex: Record<string, string>; worker: Record<string, string> }

export class OrgEnvError extends Schema.TaggedError<
  OrgEnvError,
  { readonly brand: unique symbol }
>()('OrgEnvError', { message: Schema.String }) {}

const readJson = <S extends Schema.Codec<unknown, string>>(
  schema: S,
  raw: string,
  maxBytes: number,
  label: string,
) => {
  if (Buffer.byteLength(raw) > maxBytes) {
    throw OrgEnvError.make({ message: `${label} exceeds its size limit.` })
  }

  const result = Schema.decodeOption(schema)(raw, { onExcessProperty: 'error' })

  if (Option.isNone(result)) {
    throw OrgEnvError.make({ message: `${label} has an invalid format.` })
  }

  return result.value
}

const DeclarationsJson = Schema.fromJsonString(Declarations)
const BindingsJson = Schema.fromJsonString(Bindings)

export const readOrgDeclarations = (raw: string | undefined): OrgDeclarations =>
  raw === undefined
    ? {}
    : readJson(DeclarationsJson, raw, maxOrgDeclarationBytes, '.affect/env.json')

export const readOrgBindings = (raw: string | undefined): OrgBindings =>
  raw === undefined
    ? { convex: {}, worker: {} }
    : readJson(BindingsJson, raw, maxBindingJsonBytes, 'Application environment payload')

const deploymentStage = (stage: string): typeof Stage.Type => {
  if (stage === 'prod' || stage === 'production') {
    return 'production'
  }

  if (stage === 'preview' || /^pr-[1-9][0-9]{0,8}$/u.test(stage)) {
    return 'preview'
  }

  throw OrgEnvError.make({
    message: 'Application environment bindings require a valid deployment stage.',
  })
}

const isValue = Schema.is(Value)

export const orgActionsSecret = (repositoryId: number, stage: typeof Stage.Type, name: string) =>
  `APP_${repositoryId}_${String.toUpperCase(stage)}_${String.slice(4)(name)}`

const stageDeclarations = (declarations: OrgDeclarations, environment: typeof Stage.Type) =>
  Array.filter(Record.toEntries(declarations), ([, declaration]) =>
    Array.contains(declaration.stages, environment),
  )

export const deploymentSecretNames = (
  repositoryId: number,
  stage: string,
  declarations: OrgDeclarations,
) => {
  const environment = deploymentStage(stage)

  return Array.map(stageDeclarations(declarations, environment), ([name]) =>
    orgActionsSecret(repositoryId, environment, name),
  )
}

export const selectOrgBindings = ({
  repositoryId,
  stage,
  declarations,
  readValues,
}: {
  repositoryId: number
  stage: string
  declarations: OrgDeclarations
  readValues?: OrgValueReader | undefined
}): OrgBindings => {
  const environment = deploymentStage(stage)
  const selected = stageDeclarations(declarations, environment)
  const bindings: OrgBindings = { convex: {}, worker: {} }

  if (selected.length === 0) {
    return bindings
  }

  const values = readValues?.(
    repositoryId,
    environment,
    Array.map((entry: (typeof selected)[number]) => entry[0])(selected),
  )

  for (const [name, declaration] of selected) {
    const value = values?.[name]

    if (!isValue(value)) {
      throw OrgEnvError.make({
        message: `Set the ${orgActionsSecret(repositoryId, environment, name)} Actions secret in the deploy repository.`,
      })
    }

    for (const consumer of declaration.consumers) {
      if (Buffer.byteLength(value) > valueByteLimits[consumer]) {
        throw OrgEnvError.make({ message: `${name} exceeds the ${consumer} binding size limit.` })
      }

      bindings[consumer][name] = value
    }
  }

  const encoded = Option.getOrThrow(Schema.encodeOption(BindingsJson)(bindings))

  if (Buffer.byteLength(encoded) > maxBindingJsonBytes) {
    throw OrgEnvError.make({ message: 'Selected application bindings exceed their size limit.' })
  }

  return bindings
}

const orderedEntries = (bindings: Record<string, string>) =>
  Array.sortWith(Record.toEntries(bindings), ([name]) => name, Order.String)

const encodeFingerprintInput = Schema.encodeOption(Schema.fromJsonString(Schema.Json))

export const bindingFingerprint = (
  bindings: OrgBindings,
  hmacKey: string | undefined,
  context?: string,
): string | undefined => {
  const convex = orderedEntries(bindings.convex)
  const worker = orderedEntries(bindings.worker)

  if (convex.length === 0 && worker.length === 0 && context === undefined) {
    return undefined
  }

  if (hmacKey === undefined || String.trim(hmacKey) === '') {
    throw OrgEnvError.make({
      message: 'Application environment fingerprint requires a secret key.',
    })
  }

  const input = Option.getOrThrow(
    encodeFingerprintInput(['affect-org-bindings-v1', convex, worker, context ?? null]),
  )

  return createHmac('sha256', hmacKey).update(input).digest('hex')
}
