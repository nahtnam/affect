import { sealOrgEvent } from './org-event-envelope'
import { receiveGitHubOidcWake } from './org-oidc'

type Env = {
  AFFECT_DEPLOY_CONTROLLER: string
  AFFECT_DEPLOY_OWNER_ID: string
  AFFECT_DISPATCH_TOKEN: string
}

export const relayOrgEvent = async (
  request: Request,
  env: Env,
  dispatch = fetch,
  identity = receiveGitHubOidcWake,
) => {
  const anchor = env.AFFECT_DEPLOY_CONTROLLER

  const owner =
    /^(?<owner>[A-Za-z0-9][A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/u.exec(anchor)
      ?.groups?.['owner']

  if (owner === undefined || env.AFFECT_DISPATCH_TOKEN === '') {
    return new Response(null, { status: 503 })
  }

  const hint = await identity(request, { owner, ownerId: env.AFFECT_DEPLOY_OWNER_ID })

  if (hint === undefined) {
    return new Response(null, { status: 401 })
  }

  try {
    const envelope = await sealOrgEvent(hint, env.AFFECT_DISPATCH_TOKEN, anchor)

    const response = await dispatch(
      `https://api.github.com/repos/${anchor}/actions/workflows/org-deploy.yml/dispatches`,
      {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(6000),
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${env.AFFECT_DISPATCH_TOKEN}`,
          'Content-Type': 'application/json',
          'User-Agent': 'affect-deploy-relay',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        body: JSON.stringify({ ref: 'main', inputs: { event: envelope } }),
      },
    )

    return new Response(null, { status: response.ok ? 204 : 502 })
  } catch {
    return new Response(null, { status: 502 })
  }
}

export default { fetch: (request: Request, env: Env) => relayOrgEvent(request, env) }
