import { Option, Schema, String } from 'effect'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import type { JWTVerifyGetKey } from 'jose'
import type { OrgRepositoryHint } from './org-source'

const issuer = 'https://token.actions.githubusercontent.com'
const githubKeys = createRemoteJWKSet(new URL('/.well-known/jwks', issuer))
const mainRef = 'refs/heads/main'
const maxTokenLifetime = 300
const maxAuthorizationLength = 8192

const githubId = /^[1-9][0-9]{0,15}$/u
const GitHubId = Schema.String.check(Schema.isPattern(githubId))

const Claims = Schema.Struct({
  aud: Schema.String,
  iat: Schema.Int,
  exp: Schema.Int,
  nbf: Schema.optionalKey(Schema.Int),
  repository: Schema.String.check(
    Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/u),
  ),
  repository_id: GitHubId,
  repository_owner: Schema.String,
  repository_owner_id: GitHubId,
  repository_visibility: Schema.Literal('private'),
  event_name: Schema.Literal('workflow_run'),
  ref: Schema.Literal(mainRef),
  workflow_ref: Schema.String,
})

const decodeClaims = Schema.decodeUnknownOption(Claims)

export const receiveGitHubOidcWake = (
  request: Request,
  identity: { owner: string; ownerId: string },
  key: JWTVerifyGetKey = githubKeys,
): Promise<OrgRepositoryHint | undefined> => {
  const url = new URL(request.url)
  const authorization = request.headers.get('Authorization')

  if (
    request.method !== 'POST' ||
    url.pathname !== '/github' ||
    url.search !== '' ||
    authorization === null ||
    authorization.length > maxAuthorizationLength ||
    !githubId.test(identity.ownerId)
  ) {
    return Promise.resolve(undefined)
  }

  const token = String.slice(7)(authorization)

  if (
    !String.startsWith('bearer ')(String.toLowerCase(authorization)) ||
    !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(token)
  ) {
    return Promise.resolve(undefined)
  }

  const audience = `affect-deploy:${identity.ownerId}`

  return jwtVerify(token, key, {
    issuer,
    audience,
    algorithms: ['RS256'],
    requiredClaims: ['exp'],
    maxTokenAge: maxTokenLifetime,
  })
    .then(({ payload }): Option.Option<OrgRepositoryHint> => {
      const claims = Option.getOrUndefined(decodeClaims(payload))

      if (claims === undefined) {
        return Option.none()
      }

      const repositoryId = Number(claims.repository_id)

      if (
        claims.aud !== audience ||
        claims.exp <= claims.iat ||
        claims.exp - claims.iat > maxTokenLifetime ||
        claims.repository_owner_id !== identity.ownerId ||
        claims.repository_owner !== identity.owner ||
        !String.startsWith(`${identity.owner}/`)(claims.repository) ||
        claims.workflow_ref !==
          `${claims.repository}/.github/workflows/deploy-notify.yml@${mainRef}` ||
        !Number.isSafeInteger(repositoryId)
      ) {
        return Option.none()
      }

      return Option.some({ repository: claims.repository, repositoryId })
    })
    .catch(() => Option.none())
    .then(Option.getOrUndefined)
}
