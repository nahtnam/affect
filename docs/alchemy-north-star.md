# Affect infrastructure target

One command applies the whole stack from the checked-out project. An Effect-based Alchemy stack owns the GitHub repository and its settings, the Convex project and deployments, and the Cloudflare Workers, DNS, custom domains, and Access policies. The project name comes from project configuration. The caller selects the deployment stage. Production serves the application on its canonical Cloudflare domain. Each pull request gets an independent Convex deployment and an Access-protected Cloudflare URL.

First provision starts with signed-in provider accounts, an active Cloudflare zone, and any credentials issued by external integrations. Alchemy creates the app resources and wires their outputs automatically. Account enrollment and domain registration are prerequisites.

## One place to edit values

Keep operator-managed values in one shared vault with separate Production, Preview, and Sandbox scopes. A developer can open the vault from either Mac. T3 and GitHub Actions can consume the same vault using an identity scoped to the selected environment. T3 can inject that environment into the deployment process. A trusted Actions workflow uses the same deployment command and the same value source. GitHub stores the credential needed to open the vault if the provider requires one.

The application declares the environment contract in versioned code. Each entry has a destination, validation rule, and requirements by stage. Adding a required integration takes one application declaration and one value in the relevant vault scope. Rotating a value only takes a vault edit. The workflow and deploy launcher consume the contract generically, so a new key needs no YAML changes or second mapping.

Use the destination in the declaration for routing. Keep the names that each runtime already reads. Reserve the Vite prefix for explicitly reviewed browser-public values and make their publication part of the contract. Keep runtime values private by default. When a private value genuinely belongs in multiple runtimes, declare those destinations together. Credentials used to deploy the stack stay outside the application contract.

Alchemy is the only writer of hosted application configuration. It generates and owns each stage's auth secret, origins, and Convex endpoints, then routes those outputs to their consumers. Vault values are kept outside Git and are marked secret at every private destination. Stage-generated values stay within their stage.

Bootstrap provisions separate production and preview Convex projects and publishes their IDs to the appropriate deployment configuration. It also supplies any stage-specific sender address and send-only credential through that environment's vault scope. Preview applies read their own project ID and sender settings, without reading production state or minting Cloudflare account tokens. Use an isolated test sender for previews that exercise email.

## Validate before applying

The deploy entry point loads the selected scope once and validates every required input before Alchemy can initialize its state store or mutate a provider. It checks optional integrations as complete groups and reports missing or invalid variable names without printing values. Read-only checks validate provider responses against typed schemas and confirm the expected GitHub owner, repository and commit, Cloudflare account and zone, and Convex team and project. The preview also verifies that the commit is the current head of its pull request. On first provision, generated outputs are validated before the stack uses them.

A trusted runner applies production from protected `main`. Preview applies use separate provider authority and state, restricted to preview resources. A trusted workflow deploys approved PR revisions after checks pass on that revision. Fork PRs can run keyless checks and need approval for a hosted preview. Privileged bootstrap provisions the repository and account-level resources through Alchemy. Routine app deploys use scoped credentials for the stage and have no bootstrap authority. Build steps receive only their declared build inputs. Concurrent applies serialize per stage. Rerunning the same commit and inputs is a no-op when the resources are present and match the stack.

A deploy reads the current vault values. After editing the vault, a trusted sync action reapplies production or refreshes all open previews, depending on the selected environment. It preserves their public hostnames and stage auth secrets. An open PR's expired Convex backend is recreated on the next apply or sync. Alchemy updates the Worker with the replacement backend URLs. Preview data expires with the old backend. Closing a pull request retires its preview resources. Basic GitHub checks run without app secrets, deployment credentials, or a hosted project. [Convex deployment lifecycle](https://docs.convex.dev/production/multiple-deployments)

## Local development

The default dev command starts the app with a per-checkout backend and zero credentials. An explicitly selected integration mode brings in the declared Sandbox credentials from the shared vault and uses separate local state. Rotate a Stripe or Plaid sandbox key once, and either Mac picks it up on the next integration start. Hosted credentials never enter either local mode.

The complete target stack uses neither dotenvx nor a separate Affect CLI. The repository's native dev command and a thin Alchemy launcher cover the required entry points. Patchworks distributes changes to the stack and the application contract while each downstream project keeps its own vault scopes and deployment state.

## Acceptance

- From a fresh checkout with the target accounts connected, one command provisions the GitHub repository with squash-only merges and Projects disabled, the Convex project, and the Cloudflare application and domain. A second apply preserves resource identities and generated secrets.
- Omitting a required hosted value fails before any cloud mutation. Adding and rotating a declared setting updates its intended runtime through the same workflow.
- A checked and approved pull request gets an Access-protected URL that serves the app and uses that PR's Convex backend. A Preview sync updates shared settings on active previews and restores expired backends behind the same hostname. Closing the PR removes its preview.
- A clean machine can run local development and CI without credentials. Either signed-in Mac can run the same sandbox integration without copying a key.
