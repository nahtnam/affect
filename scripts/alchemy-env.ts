import type { DeploymentInput } from '@samebase/alchemy-convex'
import type { Output } from 'alchemy/Output'
import type { EnvFromDefinition } from 'convex/server'
import { Array, Redacted, Schema } from 'effect'
import type envDefinition from '../convex/envDefinition'
import type { publicEnv as publicEnvKeys } from '../convex/envDefinition'

const singleLine = Schema.String.check(
  Schema.makeFilter((value) => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)),
)

const trimmedLine = singleLine.pipe(Schema.decodeTo(Schema.Trim))
const token = trimmedLine.check(Schema.isNonEmpty())
const emailToken = Schema.RedactedFromValue(token)

const emailAddress = singleLine.check(
  Schema.isMaxLength(254),
  Schema.isPattern(
    /^[a-z\d!#$%&'+/=?^_`{|}~-]+(?:\.[a-z\d!#$%&'+/=?^_`{|}~-]+)*@(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/iu,
  ),
)

const httpsOrigin = singleLine
  .check(Schema.isPattern(/^https:\/\/[^/?#\\@\s]+\/?$/iu))
  .pipe(Schema.decodeTo(Schema.URLFromString))

const inputs = {
  senderName: {
    name: 'AFFECT_EMAIL_FROM_NAME',
    schema: trimmedLine,
    requirement: 'be a sender name without control characters or line separators',
  },
  posthogHost: {
    name: 'AFFECT_POSTHOG_HOST',
    schema: httpsOrigin,
    requirement: 'be an HTTPS origin without credentials, a path, a query, or a fragment',
  },
  posthogKey: {
    name: 'AFFECT_POSTHOG_KEY',
    schema: token,
    requirement: 'be a nonblank PostHog project key without control characters',
  },
  previewSender: {
    name: 'AFFECT_PREVIEW_EMAIL_FROM',
    schema: emailAddress,
    requirement: 'be a full sender email address',
  },
  previewToken: {
    name: 'AFFECT_PREVIEW_EMAIL_TOKEN',
    schema: emailToken,
    requirement: 'be a nonblank Email Sending token without control characters',
  },
  rehearsalSender: {
    name: 'AFFECT_REHEARSAL_EMAIL_FROM',
    schema: emailAddress,
    requirement: 'be a full sender email address',
  },
  rehearsalToken: {
    name: 'AFFECT_REHEARSAL_EMAIL_TOKEN',
    schema: emailToken,
    requirement: 'be a nonblank Email Sending token without control characters',
  },
} as const

const sharedNames = [inputs.senderName.name, inputs.posthogHost.name, inputs.posthogKey.name]

type EnvTarget = {
  production: boolean
  rehearsal: boolean
  previewRecipients: readonly string[]
}

const needsPreviewEmail = (target: EnvTarget) =>
  !target.production && (target.rehearsal || target.previewRecipients.length > 0)

const stageEmailInputs = (target: { rehearsal: boolean }) =>
  target.rehearsal
    ? { sender: inputs.rehearsalSender, token: inputs.rehearsalToken }
    : { sender: inputs.previewSender, token: inputs.previewToken }

export const alchemyEnvKeys = (target: EnvTarget) => {
  if (!needsPreviewEmail(target)) {
    return sharedNames
  }

  const { sender, token: emailTokenInput } = stageEmailInputs(target)

  return [...sharedNames, sender.name, emailTokenInput.name]
}

const readInput = <T>(
  env: NodeJS.ProcessEnv,
  input: {
    name: string
    schema: Schema.ConstraintCodec<T, string, never, unknown>
    requirement: string
  },
) => {
  const raw = env[input.name]
  const value = raw === undefined ? undefined : Schema.decodeOption(input.schema)(raw)

  if (value?._tag !== 'Some') {
    throw new Error(`${input.name} must ${input.requirement}.`)
  }

  return value.value
}

export const readAlchemyEnv = ({ env, target }: { env: NodeJS.ProcessEnv; target: EnvTarget }) => {
  if (target.production && target.rehearsal) {
    throw new Error('A rehearsal requires a preview target.')
  }

  const { senderName, posthogHost, posthogKey } = inputs
  const hasPosthogHost = env[posthogHost.name] !== undefined
  const hasPosthogKey = env[posthogKey.name] !== undefined

  if (hasPosthogHost !== hasPosthogKey) {
    throw new Error(`Set both ${posthogHost.name} and ${posthogKey.name}, or omit both.`)
  }

  const common = {
    senderName: env[senderName.name] === undefined ? undefined : readInput(env, senderName),
    posthog: hasPosthogHost
      ? { host: readInput(env, posthogHost).origin, key: readInput(env, posthogKey) }
      : undefined,
  }

  if (target.production) {
    return { ...common, production: true as const, email: undefined }
  }

  const email = stageEmailInputs(target)

  const previewEmail = needsPreviewEmail(target)
    ? { sender: readInput(env, email.sender), token: readInput(env, email.token) }
    : { sender: '', token: Redacted.make('') }

  return {
    ...common,
    production: false as const,
    email: previewEmail,
    recipients: target.previewRecipients,
  }
}

type Binding<T> = T | Output<T>

type TextBinding = Binding<string>

type SecretBinding = Binding<Redacted.Redacted>

type BackendDefinition = EnvFromDefinition<typeof envDefinition>

type BackendEnv = {
  [K in keyof BackendDefinition]: K extends
    | 'BETTER_AUTH_SECRET'
    | 'CLOUDFLARE_API_TOKEN'
    | 'POSTHOG_PROJECT_TOKEN'
    ? Binding<Redacted.Redacted<Exclude<BackendDefinition[K], undefined>>>
    : Binding<Exclude<BackendDefinition[K], undefined>>
}

type PublicKeys = (typeof publicEnvKeys)[number] | 'VITE_CONVEX_URL' | 'VITE_CONVEX_SITE_URL'

type AnalyticsPublicKeys = 'VITE_POSTHOG_HOST' | 'VITE_POSTHOG_KEY'

type PublicEnv = Record<Exclude<PublicKeys, AnalyticsPublicKeys>, TextBinding> &
  Partial<Record<Extract<PublicKeys, AnalyticsPublicKeys>, string>>

type CheckedKeys<Bindings, Contract> = Contract &
  Record<Exclude<keyof Bindings, keyof Contract>, never>

export const alchemyBindings = <
  Origin extends TextBinding,
  Account extends TextBinding,
  AuthSecret extends SecretBinding,
  Sender extends TextBinding,
  Token extends SecretBinding,
>({
  settings,
  outputs,
}: {
  settings: ReturnType<typeof readAlchemyEnv>
  outputs: {
    origin: Origin
    accountId: Account
    authSecret: AuthSecret
    email?: { sender: Sender; token: Token } | undefined
  }
}) => {
  const email = settings.production ? outputs.email : settings.email

  if (email === undefined) {
    throw new Error('Production requires generated email bindings.')
  }

  const { senderName, posthog } = settings

  const requiredBackendEnv = {
    BETTER_AUTH_SECRET: outputs.authSecret,
    CLOUDFLARE_ACCOUNT_ID: outputs.accountId,
    CLOUDFLARE_API_TOKEN: email.token,
    EMAIL_FROM: email.sender,
    SITE_URL: outputs.origin,
    TRUSTED_ORIGINS: outputs.origin,
    POSTHOG_PROJECT_TOKEN: Redacted.make(posthog?.key ?? ''),
  } as const

  const backendEnv: typeof requiredBackendEnv &
    Pick<
      BackendEnv,
      | 'EMAIL_FROM_NAME'
      | 'POSTHOG_HOST'
      | 'PREVIEW_EMAIL_DELIVERY_DISABLED'
      | 'PREVIEW_EMAIL_ALLOWED_RECIPIENTS'
    > = requiredBackendEnv satisfies CheckedKeys<typeof requiredBackendEnv, BackendEnv>

  if (senderName !== undefined) {
    backendEnv.EMAIL_FROM_NAME = senderName
  }

  if (posthog !== undefined) {
    backendEnv.POSTHOG_HOST = posthog.host
  }

  if (!settings.production) {
    const { recipients } = settings

    if (recipients.length === 0) {
      backendEnv.PREVIEW_EMAIL_DELIVERY_DISABLED = 'true'
    } else {
      backendEnv.PREVIEW_EMAIL_ALLOWED_RECIPIENTS = Array.join(recipients, ',')
    }
  }

  // Convex deployment URLs are available after declaring the backend.
  const publicEnv = <CloudUrl extends TextBinding, SiteUrl extends TextBinding>({
    convexUrl,
    convexSiteUrl,
  }: {
    convexUrl: CloudUrl
    convexSiteUrl: SiteUrl
  }) => {
    const requiredPublicEnv = {
      VITE_SITE_URL: outputs.origin,
      VITE_CONVEX_URL: convexUrl,
      VITE_CONVEX_SITE_URL: convexSiteUrl,
    } as const

    const viteEnv: typeof requiredPublicEnv & Pick<PublicEnv, AnalyticsPublicKeys> =
      requiredPublicEnv satisfies CheckedKeys<typeof requiredPublicEnv, PublicEnv>

    if (posthog !== undefined) {
      viteEnv.VITE_POSTHOG_HOST = posthog.host
      viteEnv.VITE_POSTHOG_KEY = posthog.key
    }

    return viteEnv
  }

  return { backendEnv: backendEnv satisfies NonNullable<DeploymentInput['env']>, publicEnv }
}
