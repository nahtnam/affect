# Affect

Affect is a technical starter. [Run it locally without secrets](#run-locally-without-secrets) with the supplied defaults. Each page can use its own layout, navigation, title, copy and styles. The sample UI needs no branding setup.

## Workspace

- Root: shared Bun tooling, lockfile, Mise configuration and Convex backend.
- Web: apps/web, a TanStack Start application using Vite.
- Backend: convex/ at the repository root.
- Workspace patterns support future apps/* and packages/* without placeholder packages.

Page routes live under `apps/web/src/routes`. The pathless layouts group `/app` under `_with-user`, `/admin` under `_with-admin`, and `/sign-in` under `_without-user`.

## Run locally without secrets

Use an installed [Mise](https://mise.jdx.dev/installing-mise.html) from the checkout root:

```sh
mise trust mise.toml
mise install
bun install --frozen-lockfile
bun run local:seed  # optional demo data, safe to repeat
bun run dev
```

Use `mise exec -- bun …` for each Bun command if Mise is not activated in the current shell. First use downloads the pinned anonymous Convex backend. The only app-specific launcher here selects the checkout's anonymous target, excludes hosted credentials, and keeps the backend and browser origin isolated across checkouts.

Open `/sign-in` at the printed URL. The sample home page also links there. From the project root in another terminal, run `bun run local:code`. Enter the six-digit code for `demo@example.test` and choose **Verify code** to open `/app`. The code stays in the terminal until you enter it. Better Auth verifies it and sets the browser session cookie.

`bun run local:stop` preserves data. `bun run local:reset` stops the instance and
erases its local application data. Run `bun run dev` for an empty app after reset. Each checkout has its own ports and state in `.setup.local/`.

Convex [anonymous mode](https://docs.convex.dev/cli/agent-mode) downloads the backend and
stores its database in the CLI project's `.convex/local/default/`. Affect keeps that project
under `.setup.local/anonymous/` so an existing hosted profile cannot select the target.
First use downloads the CLI-selected backend. Later runs can reuse its cached binary
offline. Reset keeps the checkout’s CLI identity so Convex can reopen an empty database offline.
Vite inherits the URLs selected by Convex. The launcher chooses a free web port and gives
each checkout a distinct localhost hostname to isolate browser cookies. It pipes local settings
through [convex env set](https://docs.convex.dev/cli/reference/env) and starts Vite with
[convex dev --start](https://docs.convex.dev/cli/reference/dev).

The seed is an ordinary internal mutation invoked by `convex run seed:populate`.
Convex also supports `dev --run` at startup, [file imports](https://docs.convex.dev/database/import-export/import),
and [deploy --preview-run](https://docs.convex.dev/production/multiple-deployments) on preview creation.

## Setup

### Deploy a private app with GitHub Actions

Use a private, non-fork repository with `main` as its default branch. Leave `appDomain` empty for checks only.

**Trust the writers first.** Anyone who can change workflows can reference the Actions secrets available to that repository. Keep secret access for forks disabled. The shipped preview job selects only preview app secrets and excludes production email and GitHub administration credentials. Both stages use the same provider tokens, which can reach production resources in the selected Cloudflare account and Convex team. The state store also holds sensitive runtime settings. Stage selection does not isolate provider permissions. [GitHub Actions secure use](https://docs.github.com/en/actions/reference/security/secure-use)

From a directory with a configured Git identity and access to the template, create the app. Substitute the template URL, owner and slug throughout. To try the app before deployment, see [Run locally without secrets](#run-locally-without-secrets).

```sh
bunx patchworks@0.1.5 create https://github.com/OWNER/affect harbor-pine --branch main
cd harbor-pine
gh repo create OWNER/harbor-pine --private --source=. --remote=origin
```

#### Configure repository Actions

Before the first push, set up the inputs in the table.

- **One app.** Add the four secrets and one variable under **Settings → Secrets and variables → Actions** in the app repository. This also works in personal repositories.
- **Another app in a configured organization.** After creating the private repo, confirm that the organization's Actions access policy includes it and the shared tokens cover the new repo and its chosen zone. Skip any entries already available from the organization and add missing entries in the repository. Each app keeps its own custom values in the repository. Private repositories on GitHub Free use repository settings. [GitHub Actions secrets and scope](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets)

| Type     | Name                                    | Used for                                                    |
| -------- | --------------------------------------- | ----------------------------------------------------------- |
| Secret   | `ALCHEMY_GITHUB_ADMIN_TOKEN`            | Repository preferences on production runs only.             |
| Secret   | `ALCHEMY_CLOUDFLARE_API_TOKEN`          | Provisioning Cloudflare resources and cleaning up previews. |
| Variable | `ALCHEMY_CLOUDFLARE_ACCOUNT_ID`         | Selecting the Cloudflare account.                           |
| Secret   | `ALCHEMY_CONVEX_ACCESS_TOKEN`           | Managing the Convex project and deployments.                |
| Secret   | `APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN` | Sending application email in production only.               |

For private previews, the default Access policy admits Cloudflare account members. To use one-time PINs instead, add the optional secret `ALCHEMY_ACCESS_EMAILS` with comma-separated full email addresses.

Optional app variables are `EMAIL_FROM_NAME` and a PostHog pair per stage. Set `PRODUCTION_POSTHOG_HOST` and `PRODUCTION_POSTHOG_KEY` for production or `PREVIEW_POSTHOG_HOST` and `PREVIEW_POSTHOG_KEY` for previews. Use an HTTPS origin and a public project key.

For reusable defaults, share only with trusted repositories. Any of the five entries, including the delivery token, can be shared when its scope covers each app. The preview email list can also be shared. Use selected access when only some private repositories are trusted.

#### Provider permissions

- **GitHub** — Scope a fine-grained token with repository Administration write to the app repository. This permission grants broader control than the preferences applied here. The preferences job runs without a checkout or build and preserves default workflow token permissions. If an organization policy blocks Actions from creating and approving pull requests, deployment stops before provisioning. [Organization Actions policy](https://docs.github.com/en/organizations/managing-organization-settings/disabling-or-limiting-github-actions-for-your-organization) · [Workflow permissions API](https://docs.github.com/en/rest/actions/permissions#set-default-workflow-permissions-for-a-repository)
- **Cloudflare** — Scope the provisioning token to the intended account and zones. It must manage Workers and the Secrets Store used by Alchemy state, read the zone and manage its DNS and Email Sending subdomain, and manage Access apps with permission to read their identity provider. Configure the account's workers.dev namespace and the Cloudflare or one-time PIN identity provider for previews. Issue a separate token with Email Sending Write for production delivery. Only this delivery token supplies the app's Convex `CLOUDFLARE_API_TOKEN` binding.
- **Convex** — Use a team token for the intended team. Production creates the project and previews use that same project.

Set the current Actions names before switching from an earlier Alchemy workflow. Replace the former `CLOUDFLARE_EMAIL_TOKEN` secret with `APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN`. This built-in app secret uses the production naming convention and has its own input. Keep `APP_CLOUDFLARE_EMAIL_TOKEN` out of `app-env.ts`. Leave SDK and app runtime bindings unchanged.

#### Configure the app and push

1. For deployment, set `appName` (for example, `Harbor & Pine`) and `appDomain` (for example, `desk.example.com`) in `app-config.ts`. Use any display name for `appName`. It supplies defaults for authentication and email and does not identify hosted resources. Choose an unused hostname without a scheme or path in an active Cloudflare zone.
2. Set any declared app-specific Actions values in the new repository before pushing. The stock app needs none. Commit the configuration and push with a login allowed to write workflows. For an existing repository, verify `origin` and the default branch first.

   ```sh
   git add app-config.ts
   git commit -S -m "Configure Harbor & Pine"
   git push -u origin main
   ```

Each eligible checked push to `main` validates inputs, reconciles repository preferences, and runs native Alchemy. The first provisions production. Later pushes reconcile it. Eligible same-repository pull requests deploy previews once production has provisioned the state store and Convex project. All three production jobs confirm the checked commit is still `main`. The workflow enables squash-only merges, disables Issues, Projects and Wiki, and allows Actions to create and approve pull requests. Only production can bootstrap or upgrade the shared state store. Roll out Alchemy versions that change its store protocol across apps sharing that store before relying on older workflows to deploy or close previews.

**Names and URLs.** The Worker and Convex project use the repository slug plus a short, lossless encoding of its GitHub repository ID. For example, repository ID 612 gives `harbor-pine-rh0` and PR 12 gets `harbor-pine-rh0-pr-12.<account>.workers.dev`. Affect converts GitHub names such as `Shop_Web` to `shop-web` and shortens only the readable prefix for long names. Two repositories with the same slug get different names, even on shared provider accounts. The production site still uses `appDomain`. Use a distinct production hostname for each app.

**Email sending.** If `appDomain` is `desk.example.com`, Cloudflare verifies `mail.desk.example.com` as a sending domain and manages the sending DNS records. Convex sends production sign-in codes from `auth@mail.desk.example.com` using the delivery token. This setup creates no mailbox. [Cloudflare Email Sending subdomains](https://developers.cloudflare.com/email-service/configuration/subdomains/)

You can change `appName` independently. Coordinate repository renames, provider moves and domain changes with the existing deployment state. Close active previews before clearing `appDomain`. If this repository already has a stack under the earlier naming scheme in the selected Cloudflare account and Convex team, keep using that revision until its resources have been reviewed. The new stack stops when it sees legacy stages and leaves those resources in place.

#### Update from the template

Patchworks creates a pinned update workflow. For ordinary updates from a public template, leave `PATCHWORKS_TOKEN` unset. The workflow uses GitHub's built-in `GITHUB_TOKEN` once Actions can create pull requests. A writer must approve the resulting PR checks. Bot-authored PRs skip previews, and pushes made with `GITHUB_TOKEN` do not trigger production deployment. [GitHub Actions workflow triggers](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)

If an update changes even one file in `.github/workflows/`, Patchworks 0.1.5 stops the entire update before publishing a branch or opening a PR with the built-in token. From a clean checkout of your app’s current `main`, apply that update locally with your usual GitHub login that can push workflow changes. [Patchworks v0.1.5 action](https://github.com/ludicroushq/patchworks/blob/v0.1.5/action.yml)

```sh
git fetch origin main
git switch --no-track -c patchworks/workflow-update origin/main
report=$(mktemp)
bunx patchworks@0.1.5 update --report "$report"
cat "$report"
git status --short
git diff
```

Each run applies one template commit. Review the diff and report. If it says `conflicts`, resolve the changes and remove any reject files before committing. An `up-to-date` report means there is nothing to submit. Include `.patchworks.json` so Patchworks remembers the applied template commit. Use your existing Git signing setup for the signed commit.

```sh
git add -A
git diff --cached
git commit -S -m "Apply Patchworks template update"
git push -u origin HEAD
gh pr create --fill
```

Use the same local path for a private template you can already read. If you choose to automate private-template reads or workflow updates, set the optional `PATCHWORKS_TOKEN` secret with the relevant template Contents read or app Workflows write permissions alongside app Contents and Pull requests write.

#### Add or rotate a server secret

A new app needs no custom secrets. Import `Schema` from `effect` in `app-env.ts`, add one entry inside `appEnv`, and commit that file. Choose only the consumers and stages you need.

```ts
APP_SERVICE_KEY: {
  consumers: ['convex', 'worker'],
  stages: ['production', 'preview'],
  required: true,
  schema: Schema.Trim.check(Schema.isMinLength(32)),
},
```

Set one individual Actions secret per selected stage. The runtime key is `APP_SERVICE_KEY`.

```sh
gh secret set APP_PRODUCTION_SERVICE_KEY --repo OWNER/harbor-pine
gh secret set APP_PREVIEW_SERVICE_KEY --repo OWNER/harbor-pine
```

Add one named mapping per participating stage in [check.yml](.github/workflows/check.yml). The `&production-inputs` map is reused for production validation and deployment. The `Deploy preview` step has its own map.

```yaml
# Under &production-inputs
APP_SERVICE_KEY: ${{ secrets.APP_PRODUCTION_SERVICE_KEY }}
# Under Deploy preview
APP_SERVICE_KEY: ${{ secrets.APP_PREVIEW_SERVICE_KEY }}
```

Set the deployment values in GitHub Actions. The checked workflow passes the selected stage's inputs to Alchemy, which writes Convex bindings to that deployment and Worker bindings to that Worker. Convex reads its own deployment environment. Use `app-env.ts` to declare and validate custom bindings, and the named YAML maps to choose their GitHub values. The stack validates required values before contacting providers. The built-in production email token keeps its separate mapping. To rotate a value, replace its GitHub secret and start a new run for that stage. [Convex deployment environment](https://docs.convex.dev/production/environment-variables)

Use `appSecret('APP_SERVICE_KEY')` from `convex/env.ts` on the Convex side. In a Worker `.server.ts` file, import the Node-compatible environment. [Cloudflare Worker secret bindings](https://developers.cloudflare.com/workers/configuration/secrets/)

```ts
import { env as runtimeEnv } from 'node:process'

export const readServiceKey = () => runtimeEnv['APP_SERVICE_KEY']
```

Keep these values in server-only code. When upgrading from the numbered mapping, keep the existing named GitHub secrets and add the lines above for your declared keys. If upgrading from `.affect/env.json`, move the declarations and delete that file. Replace the legacy `AFFECT_PRODUCTION_APP_SECRETS` and `AFFECT_PREVIEW_APP_SECRETS` bundles with individual secrets.

#### Share and retire a preview

The checked PR head, author and actor must still qualify. The workflow requires human writers in the same repository. After the checks pass, open the PR's successful `check` workflow run and look for `siteUrl` at the end of the **deploy-preview → Deploy preview** log. The workflow creates a PR Worker and named Convex preview deployment in the production-owned project. App email and OTP delivery are disabled. Cloudflare Access protects the Worker by default.

To share PR 12 publicly, set its repository variable and run a fresh eligible preview deployment.

```sh
gh variable set PUBLIC_PREVIEW_PR_12 --body true --repo OWNER/harbor-pine
```

To restore Access, set it to `false` and successfully redeploy that PR. Remove a closed PR's variable before reopening it if it should be private. Verify access after each change, especially following a failed run. Preview Worker HTML carries the best-effort `X-Robots-Tag: noindex` crawler hint.

Closing or merging an eligible PR runs native `alchemy destroy` from trusted `main`. It shares the preview's queue and checks that the same PR head is still closed before contacting providers. Alchemy deletes the Worker before its Access app and Convex preview. Reopening during cleanup can race the close. Closing can permanently remove preview data.

For a temporary failure with unchanged inputs, rerun the failed job for the same stage. A code fix needs a new checked push. After rotating a secret, trigger a fresh run by pushing to `main` for production or updating the PR branch for a preview. The run picks up the values available when it is queued. [GitHub workflow reruns](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs) · [When GitHub reads secrets](https://docs.github.com/en/actions/reference/security/secrets#when-github-actions-reads-secrets)

Affect uses the installed providers for reconciliation and cleanup. The pinned Access provider may leave an Access app behind after a rejected delete, and an unchanged deploy may leave a policy edited in the dashboard as-is. Verify the policy when changing preview visibility. If a failed job or leftover resource needs investigation, give an agent the run and its exact stage. In `affect-org-state`, inspect `affect-repo-<Cloudflare account ID>-<Convex team ID>-<GitHub repository ID>/<stage>`. Earlier stacks in the same store start with `affect-org-`. Compare the recorded IDs with the Worker, Access app, Email Sending subdomain or Convex deployment before approving repair. In particular, check for a missing sender ID or a changed Convex production default before rerunning a stack with manual provider changes. Keep state values out of logs.

A disabled workflow or a missed close event leaves no run to retry. Inspect that stage before clearing `appDomain` or retiring the app. There is no automatic backfill.

## Current root commands

- bun run dev: development profile when keyed, otherwise foreground anonymous local Convex and Vite.
- bun run dev:localhost: direct loopback web server.
- bun run build, bun run start, bun run preview: app build and runtime commands.
- bun run typecheck: root, Convex and web type checks.
- bun run test: Vitest tests.
- bun run lint, bun run format:check, bun run knip: focused quality tools.
- bun run check: sequential broad quality pipeline used by CI.

For ordinary changes, use the focused adjacent test(s) and necessary typecheck; a full check/build is not the default.

<details>
<summary>Existing encrypted profiles and Vercel deployments</summary>

### Encrypted hosted profiles

The Affect CLI remains available for existing encrypted development profiles and Vercel workflows. Initialize those profiles explicitly:

```sh
bash scripts/setup.sh --hosted --team 11 --project 22 \
  --profiles development,preview,production --site-url https://app.example.com \
  --non-interactive
```

Replace the numeric team/project IDs and public origin with the intended targets. This checkout pins the published Affect CLI 0.0.7. Setup checks exact `affect env init` capability before initialization; older incompatible checkouts stop with a fixed prerequisite error. Fixture checks alone do not establish acceptance against a real hosted account.

That one command installs the toolchain and frozen dependencies before initializing or restoring profiles, so no development ciphertext or private key is required beforehand. Provide separately authorized Convex authentication: an existing native saved login/PAT, `CONVEX_ACCESS_TOKEN`, or an `AFFECT_CONVEX_TOKEN` team token. Noninteractive first use must explicitly select the numeric team, existing project (`--project`) or new project name (`--create-project`), and comma-separated profiles. This setup entry point requires `development` for its final local validation and rejects other selections before provider operations; direct `affect env init` can initialize other profile combinations. `--site-url` is the exact hosted app origin; optional `--dev-deployment` and `--prod-deployment` bind existing deployment names. Optional `--values` supplies a private JSON settings file for external-service inputs. Broad account/team credentials authorize setup only and must never enter encrypted app profiles, host runtime configuration or logs.

The CLI records verified IDs/profile choices without tokens in `affect.json`, stores each matching private key in an ignored owner-only profile keyfile, and uses native Convex custody to make subsequent authorized clones recoverable. Development and production custody belongs to their respective deployments. Preview-family custody uses the project's default environment variables restricted to preview deployments and contains only preview-scoped credentials. Existing keys and production settings are preserved: conflicting or unverifiable values stop initialization instead of triggering rotation or overwrites.

Vercel delivery is optional and requires separate Vercel authentication plus explicit `--vercel-project`, `--vercel-account`, and, for a team account, `--vercel-team`. Convex authorization never authorizes a host account. Matching `DOTENV_PRIVATE_KEY` values are delivered to separate development/preview/production targets. `--configure-host-build` requires host Root Directory `apps/web` and inclusion of source files outside that directory, then adopts `cd ../.. && bunx --no-install affect deploy` only when the existing build command is empty or already matches. Incompatible host build settings fail before provisioning; setup does not change the host root or source inclusion. It does not link Git, select domains or publish the frontend. Existing unreadable host secrets or conflicting values require explicit resolution and are not replaced.

New development profiles default to `http://localhost:3000`; start them with:

```sh
VERCEL_ENV=development bash scripts/mise.sh exec -- bun run dev:localhost
```

Use `--dev-origin` only for a known exact development origin, including an actual advertised Portless origin. Initialization does not invent or broadly trust a Portless hostname. Restored profiles retain their existing origins and can continue using their configured Portless workflow.

For an already provisioned development profile, the default command remains local:

From the repository root, locally or in a cloud setup field:

```sh
bash scripts/setup.sh
```

The default command installs Mise, the pinned Bun 1.4.4 and Node 24.22.2, and frozen workspace dependencies. With a development key it verifies the **development** profile. Without one it prepares anonymous local Convex. It is noninteractive and repeatable. Setup requires Bash, curl, standard filesystem/archive utilities and public package/tool download access. Keyed setup also needs provisioned ciphertext at `env/development/.env`, and its matching `DOTENV_PRIVATE_KEY` as an actual environment variable or the existing saved local keyfile. The template contains no encrypted profile; a key alone cannot create one or configure a backend. This default path never invokes hosted initialization.

The development key is saved locally in ignored `env/development/.env.keys` with owner-only permissions, after successful validation. This lets later commands decrypt the profile even when a cloud provider exposes the key only during setup. Treat this local file as a credential: keep the workspace private, exclude it from artifacts, and delete it when retiring the environment. No decrypted profile or other setup secrets are saved. An HTTP proxy secret is a value injected into outbound HTTP requests; it is not process key material and cannot decrypt a profile. Package-download proxy credentials remain provider-owned and must be available again if a later install needs them.

Run ordinary commands through the repository's Mise entry point. It restores the selected native paths before invoking Mise, including in fresh noninteractive shells with a read-only HOME:

```sh
VERCEL_ENV=development bash scripts/mise.sh exec -- bun run dev
VERCEL_ENV=development bash scripts/mise.sh exec -- bun run test -- tests/effect.test.ts
```

Setup preserves HOME and reuses an existing executable Mise when available. It respects explicit native directory settings and selects writable defaults, falling back to ignored `.setup.local` storage in the repository. Native path settings persist as data in owner-only `.setup.local/toolchain.paths`; keys, profile selectors and proxy credentials are excluded. Keep this local state out of exported artifacts. To change a native path, rerun setup with that setting.

Explicit `VERCEL_ENV=development` keeps cloud runners with `CI=true` on the intended development profile. Keyed setup always validates development but does not change native profile selection: `VERCEL_ENV`, then exact `CI=true` / `GITHUB_ACTIONS=true`, otherwise `development`. The stored development key is used only for development and only when no process `DOTENV_PRIVATE_KEY` is supplied. Preview, production and CI require their own matching process key; they never fall back to the saved development key.

`bash scripts/setup.sh` prepares an anonymous local backend when no development key is available. `bun run dev` uses that backend in the foreground until Ctrl-C. With a process key or the saved development key it starts the Portless web app against the development profile. An invalid key stops startup. Use the advertised origin for browser requests and backend auth trust; Portless supplies `PORTLESS_URL`, so `VITE_SITE_URL` may be blank for this mode. For direct loopback, use `bun run dev:localhost` through the same Mise command and set `VITE_SITE_URL` to `http://localhost:3000`. Hosted authentication also requires the exact public origin, with matching `SITE_URL` and `TRUSTED_ORIGINS` in the selected backend. Default setup does not modify those settings, start a Convex watcher, sync, provision or deploy. Explicit `--hosted` authorizes the initialization workflow only; deployment remains a separate transition.

Keyless checks use ordinary Mise activation:

```sh
bash scripts/mise.sh exec -- bun run test -- tests/effect.test.ts
```

`affect env` prints secret-bearing shell exports; do not log it. Missing profile/key, invalid ciphertext, wrong key or incomplete public origins fail setup with a secret-safe error. Use the repository's normal instructions for subsequent work; there is no generic Start or setup skill to invoke.

## Environment contract

Vite publishes `VITE_` values by default, so treat every such value as public and keep server secrets unprefixed. The web env module now passes five named public values into the app configuration rather than handing the full runtime env object to T3. A synthetic production transform confirmed that unrelated prefixed and unprefixed markers were absent; Vite development still uses its normal prefix behavior, so this is not a hard development allowlist. The root template remains a list of names, not an exposure control.

The browser build requires `VITE_CONVEX_URL` and `VITE_CONVEX_SITE_URL` as HTTP(S) origins. `VITE_SITE_URL` may be blank for the root Portless development command, which supplies `PORTLESS_URL`; direct loopback and hosted authentication require it to be the exact browser origin. `VITE_POSTHOG_HOST` and `VITE_POSTHOG_KEY` are optional public analytics settings; analytics is omitted when the pair is absent or invalid. These variables and the Better Auth browser client do not contain server credentials.

The Convex server declaration requires `BETTER_AUTH_SECRET`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `EMAIL_FROM`, `SITE_URL`, `TRUSTED_ORIGINS`, and `POSTHOG_PROJECT_TOKEN`. The Better Auth secret must be at least 32 characters; `SITE_URL` and each trusted origin must be HTTP(S) origins. An empty PostHog project token disables analytics; `POSTHOG_HOST` is optional. Keep these values unprefixed in the encrypted profile. `DOTENV_PRIVATE_KEY` decrypts the selected profile; `CONVEX_DEPLOY_KEY` identifies a deployment for CLI operations and must remain secret. The profile selector prefers `VERCEL_ENV`, then CI/GitHub Actions, then `development`; preview, production and CI profiles are separate. The template supplies no profiles. The four exact `env/{development,preview,production,ci}/.env` paths may contain provisioned ciphertext; private keys, keyfiles, local dotenv files and other dotenv paths remain ignored.

For Cloudflare email, keep `EMAIL_FROM` as the sender address (for example, `auth@example.com`). Optional server-only `EMAIL_FROM_NAME` sets its display name; an unset or whitespace-only value falls back to the shared `appName` in `app-config.ts`, also used by Better Auth. Delivery uses Cloudflare's native REST `{ address, name }` sender representation, so quotes and Unicode names do not require manual header escaping. Existing `Name <address>` values in `EMAIL_FROM` retain their embedded name and take precedence over `EMAIL_FROM_NAME`; use a bare address to select the new override or app-name fallback. Development capture keeps its existing sender-string format. Put the optional setting in the selected encrypted profile and use the separately authorized native environment-sync/deploy workflow below to apply it; it is not a browser variable and does not require a CLI upgrade. See [Cloudflare named-address examples](https://developers.cloudflare.com/email-service/examples/email-sending/recipients/).

## Production configuration

Provision the selected encrypted `env/<profile>/.env` before building. Profile selection matches the CLI: `VERCEL_ENV`, then `ci` when `CI=true` or `GITHUB_ACTIONS=true`, otherwise `development`. A local app-only production build can use `VERCEL_ENV=production affect run -- bun run build`; this builds artifacts and does not deploy anything. Build-time public configuration still needs the intended origins. Nitro selects the host preset; set `NITRO_PRESET=node-server` explicitly for a generic Node artifact when building with Vercel environment metadata.

The build rejects missing profiles, plaintext values and private-key assignments. It packages only the selected `.env` as a Nitro server asset, including the dotfile explicitly. Other profiles, adjacent files and keyfiles are excluded. Never put profiles in public assets or copy decrypted dotenv files into output.

At cold start, the server reads the bundled ciphertext and decrypts it with native dotenvx before dynamically importing the application handler. The runtime needs only the matching `DOTENV_PRIVATE_KEY` as app configuration; the profile is already inside the server artifact. No runtime profile selector, external env file, CLI process wrapper, plaintext secret transport or Vercel-specific source branch is required. Missing or incorrect keys fail initialization with a fixed error. Development keeps its existing CLI/Mise profile activation.

`convex/env.config.ts` re-exports `publicEnv` from the neutral `convex/envDefinition.ts`. This array lists intentionally browser-safe additions (`VITE_SITE_URL`, `VITE_POSTHOG_HOST`, `VITE_POSTHOG_KEY`); the CLI owns the two canonical Convex URLs. Affect CLI 0.0.7 forwards only these declared additions, never all `VITE_` values or backend declarations. New browser values must be deliberately listed and consumed by the app. Keep server settings unprefixed.

This contract configures the web runtime. Convex backend settings, provider credentials and remote deployment targets still require their own explicit setup and authorization.

## Convex operations

A Convex watcher or command may affect remote state. Before running one, resolve the exact account/team, project, deployment and development/preview/production environment, then confirm the task authorizes that action.

- Native bunx --no-install convex dev watches functions and can push them to the selected development deployment. It is not part of frontend startup.
- Native `bunx --no-install convex codegen` writes generated files locally. It does not deploy running functions, but this project's component discovery may need a verified development target context. Never hand-edit `convex/_generated`.
- Native Convex env list/get/set supports backend settings. Use only for an authorized exact target and preserve secrets in protected inputs rather than shell arguments.
- `MISE_NO_ENV=1 bash scripts/mise.sh exec -- bunx --no-install affect env sync-dev` reads the development profile directly, verifies its development-scoped key against deployment identity and canonical `VITE_CONVEX_URL` / `VITE_CONVEX_SITE_URL` values, then writes only present settings declared by `convex/env.config.ts`. Provide the matching development `DOTENV_PRIVATE_KEY`. This is a remote environment mutation, not a code deployment: resolve and authorize the exact team, project and development deployment separately. Never run it automatically at app startup.
- `bash scripts/mise.sh exec -- bunx --no-install affect deploy` requires `VERCEL_ENV=preview` or `production`, the matching encrypted profile and key, and `VERCEL_GIT_COMMIT_REF` for preview. During the native Convex deploy callback, the CLI writes declared settings before the TanStack build and final backend push. Settings can change even if the build fails. The command may push Convex functions, schema and indexes; it does not publish frontend assets. Resolve and authorize the exact target separately. Do not use it as local setup or add `NEXT_PUBLIC_*` aliases.

Optional host configuration during explicit hosted initialization is separate from frontend publication and backend deployment.

## Deploying existing encrypted profiles

An isolated hosted development deployment was used for owner-reported checks, but its current state is not reverified here. No deployment authorization is implied. Do not run deployment commands as local setup.

The native Convex pattern `bunx --no-install convex deploy --cmd 'bun run build'` runs the web build as part of a backend deployment. The pinned Convex CLI detects Vite/TanStack from the root manifest and supplies both `VITE_CONVEX_URL` and `VITE_CONVEX_SITE_URL` to the build command; this behavior was confirmed by installed-source inspection, not by running a deploy. The command can push Convex functions, schema and indexes to the selected deployment; it does not publish frontend assets to a hosting provider. Target resolution can select the project's default production deployment when `CONVEX_DEPLOYMENT` is set. Before any use, resolve the exact account/team, project, deployment and environment, then confirm the task authorizes that write. This documented native pattern is not a configured script or approved deployment plan.

Affect's app consumes `VITE_CONVEX_SITE_URL` for Better Auth. Convex's installed Vite/TanStack detection supplies both public URLs to the child build. During the native Convex deploy callback, Affect CLI 0.0.7 writes the selected preview/production profile's declared settings before the TanStack build and final backend push. A build failure does not roll back that environment write; backend deployment and environment configuration require exact-target authorization. The CLI does not publish frontend assets.

For previews, the CLI resolves the frontend origin from `VERCEL_URL` or an explicit `AFFECT_PREVIEW_ORIGIN` and uses the native branch deployment’s canonical Convex URLs. It applies the same origins to backend authentication, the browser build and a temporary encrypted runtime profile using the existing preview key. Deployment/provider controls stay out of that runtime payload; the committed profile is restored after the build. Native branch deployments are created or reused without resetting data.

### Preview sign-in

The preview inbox is optional. Without it, previews use ordinary email delivery when email settings are configured.

Enable the inbox only on projects with Vercel Authentication protecting every preview URL. Any visitor who passes Vercel Authentication can request a code for **any email address** and sign in as that user on that preview backend. If protection is disabled, anyone with the preview URL can do this.

From the repository root, add a generated server-only secret to the encrypted preview profile once, then include the updated encrypted profile in the site's next preview deployment:

```sh
bunx --no-install affect dotenvx -- set PREVIEW_INBOX_SECRET "$(openssl rand -hex 32)" -f env/preview/.env
```

The secret must contain at least 32 random characters. The deploy callback binds the inbox to the verified preview backend. Sign in on the exact configured preview origin and open Devtools → Emails → Load emails. The latest message belongs to that browser and expires after five minutes.

</details>

## Development references

- [Mise installation and pinned installer options](https://mise.jdx.dev/installing-mise.html)
- [Mise native directory settings](https://mise.jdx.dev/directories.html)
- [Mise environment directives and keyless execution](https://mise.jdx.dev/environments/)
- [dotenvx private key files](https://trust.dotenvx.com/docs/env-keys-file)
- TanStack Start: https://tanstack.com/start/latest
- Convex + Better Auth + TanStack Start: https://labs.convex.dev/better-auth/framework-guides/tanstack-start
- Convex + TanStack Query: https://docs.convex.dev/client/tanstack/tanstack-query
- Native Convex deploy command and target selection: https://docs.convex.dev/cli/reference/deploy
- Convex environment settings: https://docs.convex.dev/production/environment-variables
- TanStack Intent setup: https://tanstack.com/intent/latest/docs/getting-started/quick-start-consumers

The combined integration guide is a starting point. This project additionally requires confirmed absence of a session to be distinguished from service/adapter failure; a token 401 by itself is ambiguous.
