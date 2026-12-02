import { CloudflareApiLive, CloudflareEnvironment } from '@alchemy.run/cloudflare'
import * as Alchemist from 'alchemy/Alchemist'
import { AuthProvidersLive } from 'alchemy/Auth'
import { ConfigProvider, Effect, Layer, Redacted, Schema } from 'effect'

class PlanCredentialError extends Schema.TaggedError<
  PlanCredentialError,
  { readonly brand: unique symbol }
>()('PlanCredentialError', {
  message: Schema.String,
}) {}

const credentialUnavailable = () =>
  PlanCredentialError.make({
    message: 'Could not resolve an existing Cloudflare bearer credential for the guarded plan.',
  })

const credentialsLayer = (profile: string | undefined) => {
  const config = ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({ ALCHEMY_PROFILE: profile, CI: 'false' }),
  )

  return CloudflareApiLive().pipe(
    Layer.provide(AuthProvidersLive),
    Layer.provide(Layer.merge(Alchemist.layer(), config)),
  )
}

export const readPlanCredential = ({
  accountId,
  profile,
}: {
  accountId: string
  profile: string | undefined
}) =>
  Effect.gen(function* resolveCredential() {
    const credentials = yield* CloudflareEnvironment.current

    if (credentials.accountId !== accountId || credentials.type === 'apiKey') {
      return yield* credentialUnavailable()
    }

    return credentials.type === 'oauth' ? credentials.accessToken : credentials.apiToken
  }).pipe(
    Effect.provide(credentialsLayer(profile)),
    Effect.scoped,
    Effect.timeout('30 seconds'),
    Effect.map(Redacted.value),
    Effect.catchCause(() => Effect.fail(credentialUnavailable())),
  )
