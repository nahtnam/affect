# Deploy Affect with Alchemy

Alchemy v2 uses Effect for its infrastructure engine. The root stack declares the private GitHub repository, Cloudflare Worker and custom domain, Email Sending subdomain and API tokens, and Convex project and deployments. This path uses the community Convex provider with the pinned native Convex CLI. The Cloudflare state store shares encrypted deployment state across invocations.

See the [infrastructure north star](alchemy-north-star.md) for the intended workflow across hosted deploys, CI, and local development.

## Set up credentials once

Use a Cloudflare account with an active DNS zone you own, Workers, and Email Sending enabled. To create private previews, enroll the account in Cloudflare Zero Trust. Use a Cloudflare Alchemy profile for that account with permission to deploy Workers and static assets, manage their custom domains and Access applications, provision Email Sending and account tokens, and initialize or access the Alchemy state store. Sign in to GitHub.com with `gh auth login`. The launcher uses that identity for setup checks and passes its token to Alchemy. That identity needs permission to create private repositories and set their options under the chosen owner.

Put these values in your shell or an owner-readable `.env.alchemy.local` at the repository root. Keep that file out of Git. Values in the file take precedence over shell values for the listed settings. Use a Convex team access token for the exact team you intend to provision. The stack checks the token's team before provisioning project resources.

| Setting                                     | Value                                                                                            |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `AFFECT_GITHUB_OWNER`                       | Target GitHub user or organization                                                               |
| `CLOUDFLARE_ACCOUNT_ID`                     | Cloudflare account selected in the Alchemy profile                                               |
| `AFFECT_CLOUDFLARE_ZONE`                    | Existing Cloudflare-managed DNS zone, such as `example.com`                                      |
| `AFFECT_CLOUDFLARE_ZONE_ID`                 | ID of that zone                                                                                  |
| `AFFECT_CONVEX_TEAM_ID`                     | Numeric Convex team ID                                                                           |
| `CONVEX_ACCESS_TOKEN`                       | Convex team access token, used only by the provisioning process                                  |
| `AFFECT_PREVIEW_EMAILS`                     | Comma-separated Cloudflare Access allowlist, required for previews                               |
| `AFFECT_EMAIL_FROM_NAME`                    | Optional sender display name                                                                     |
| `AFFECT_POSTHOG_HOST`, `AFFECT_POSTHOG_KEY` | Optional pair for browser analytics and Convex tracing. Use a publishable PostHog project token. |

A specific `ALCHEMY_PROFILE` is optional. Consult the [Alchemy profile docs](https://alchemy.run/environments/profiles/) for profile configuration and [Cloudflare state docs](https://alchemy.run/state-store/) for its bootstrap permissions. Initial account enrolment, purchasing a domain, and connecting an existing registrar's nameservers are separate from deployment.

## Provision and deploy

With the pinned Bun and Node installed, run `bun install --frozen-lockfile` once. From a clean checkout containing the application you want to publish, run:

```sh
MISE_NO_ENV=1 bash scripts/mise.sh exec -- bun run infra:deploy my-app
```

This applies the production stack, then pushes the checked-out commit to `main` if Alchemy created an empty repository. It adds an `origin` only if the checkout has none. If the target already has commits, production requires the commit already on its `main`. Use a fresh slug for new projects. The launcher only reuses private repositories marked as provisioned by this stack. Existing infrastructure and state migration require a separate adoption procedure. If state is lost, recover it before retrying. Retained mail resources require explicit adoption.

For a Patchworks-managed app, use `patchworks create` from the Affect template first, then run the same deploy command inside the new project. Patchworks carries subsequent stack and script changes as source updates. Review the update PR, merge it, and deploy the resulting commit. Resource names and stage identities stay stable for the same project and account settings.

To deploy a PR preview, check out its trusted head commit in the new repository and run:

```sh
MISE_NO_ENV=1 bash scripts/mise.sh exec -- bun run infra:deploy my-app pr-42
```

This reuses the provisioned project and mail subdomain, creates an isolated Convex preview, and attaches Cloudflare Access to a separate Worker. It sets the exact preview hostname as the frontend origin and Convex trusted origin. Preview sign-in uses real email OTP. GitHub Actions continues to run the repository's checks. Operators deploy previews and production from their signed-in machine, so deployment credentials do not have to be copied to GitHub. Use trusted source only. Run one deployment per stack and stage at a time. Convex preview deployments can expire, and a Cloudflare preview Worker remains until explicitly retired.

After deploy, open the returned HTTPS URL and exercise OTP sign-in and the protected app. DNS, TLS, and sender readiness are provider operations, so an applied stack can precede their availability. The draft has local Worker evidence only. Fresh-account provisioning, external OTP delivery, and a no-op second apply still need a hosted rehearsal. Worker-side tracing is disabled on this adapter.

## Rehearse an existing repository on Cloudflare

GitHub Actions checks run without deployment credentials. The current launcher only deploys previews from a repository that it provisioned, derives the hostname as `<project>-pr-N.<zone>`, reads the Convex project and mail subdomain from the stack's production state, and creates an account-level Email Sending token.

A direct rehearsal from an existing repository needs a preview-only path. It uses a signed-in GitHub CLI to verify the exact PR head and targets a dedicated sandbox Convex project. The Alchemy Cloudflare profile needs state access, read access to the active test zone, Workers and custom domain permissions, and Zero Trust Access permissions. The rehearsal uses an unused hostname in that zone and an email allowlist. Set up Access before attaching the hostname. The Convex team needs room for a preview deployment and a team access token. Its project preview deploy key alone cannot set the per-preview auth and origin variables with the pinned provider.

The application currently requires email settings even for a Worker smoke test. Use a verified sandbox sender and an existing send-only token for the rehearsal. A mail-free smoke test would first need an explicit no-mail mode in the backend. The current preview inbox is specific to the Vercel adapter.

Before applying, confirm CI passed on the exact PR head. The current launcher checks the SHA, so the operator checks CI separately. Verify unauthenticated Access behavior, authorized SSR page load, and the connection to the sandbox Convex deployment. For a full rehearsal, exercise email OTP and a protected page, then reapply the same revision and confirm the preview URL, Convex deployment, and generated settings stay stable.

## How environment values flow

| Destination                              | Values                                                                                                                                                                                          |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Convex backend                           | A stable per-stage Better Auth secret, an account-level token restricted to Email Sending Write, sender address and display name, exact web origin and trusted origins, optional PostHog config |
| Cloudflare Worker and Vite browser build | Canonical Convex deployment and HTTP-action URLs, exact web origin, optional public PostHog values                                                                                              |
| Provisioning process                     | Alchemy credentials, GitHub sign-in, and the Convex team access token                                                                                                                           |

The stack declares the values once and connects outputs to consumers. The email API token and auth signing secret reach Convex through Alchemy and stay out of the app bundle. The Worker needs no runtime decryption key for its current configuration. Convex keeps Better Auth and its data. Avoid exposing raw Alchemy state, which contains access to secrets. Do not add deployment secrets to Vite's `VITE_` namespace.

## Affect CLI after this change

Cloudflare deployment no longer calls `affect env init`, `affect env sync-dev`, or `affect deploy`. Keep the existing Affect CLI pin while encrypted-profile activation, keyed local development, and the Vercel path still use it. Full removal requires migrating those consumers and rehearsing first deploy, preview sign-in, and repeat deploy on the Alchemy path.
