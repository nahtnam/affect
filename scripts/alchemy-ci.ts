import { Array, Record, Schema } from 'effect'

const previewStage = Schema.String.check(Schema.isPattern(/^pr-[1-9][0-9]{0,8}$/u))
const revisionSchema = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u))
const configSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String))

export const readTrustedPreview = ({
  args,
  env,
}: {
  args: readonly string[]
  env: NodeJS.ProcessEnv
}) => {
  const [stage, revision, extra] = args
  const repository = env['GITHUB_REPOSITORY']

  if (
    env['GITHUB_ACTIONS'] !== 'true' ||
    env['GITHUB_REF'] !== 'refs/heads/main' ||
    env['GITHUB_REF_PROTECTED'] !== 'true' ||
    repository === undefined ||
    extra !== undefined ||
    !Schema.is(previewStage)(stage) ||
    !Schema.is(revisionSchema)(revision)
  ) {
    throw new Error('Trusted CI requires protected main, a preview stage, and a full reviewed SHA.')
  }

  const input = Schema.decodeUnknownOption(configSchema)(env['AFFECT_PREVIEW_DEPLOY_CONFIG'])

  if (input._tag === 'None') {
    throw new Error('The preview deploy configuration must be a JSON object of strings.')
  }

  return { stage, revision, repository, settings: input.value }
}

export const validateTrustedPreviewSettings = ({
  settings,
  allowed,
}: {
  settings: Readonly<Record<string, string>>
  allowed: readonly string[]
}) => {
  if (Array.some(Record.keys(settings), (key) => !Array.contains(allowed, key))) {
    throw new Error('The preview deploy configuration contains an unsupported setting.')
  }
}
