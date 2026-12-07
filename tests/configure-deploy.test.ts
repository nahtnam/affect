import { Array, String } from 'effect'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { platform } from 'node:process'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const script = fileURLToPath(new URL('../scripts/configure-deploy.sh', import.meta.url))
const canonicalRepo = 'Test-Org/Affect'
const account = String.repeat(32)('a')
const requiredSecrets = ['DEPLOY_GITHUB_TOKEN', 'CLOUDFLARE_API_TOKEN', 'CONVEX_ACCESS_TOKEN']
const directories: string[] = []

type Fixture = {
  origin?: string
  admin?: boolean
  defaultBranch?: string
  archived?: boolean
  appDomain?: string
  workflow?: string
  storedAccount?: string
  storedController?: string
  secrets?: string[]
  terminal?: boolean
  promptMode?: string
}

const github = globalThis.String.raw`#!/bin/bash
set -euo pipefail
printf '%s\n' "$*" >> calls

unexpected() {
  printf 'Unexpected gh invocation: %s\n' "$*" >&2
  exit 2
}

if [[ "$*" == 'config get prompt' ]]; then
  printf '%s\n' "$FIXTURE_PROMPT_MODE"
  exit 0
fi

if [[ "$1" == api ]]; then
  [[ "$2 $3" == '--hostname github.com' ]] || unexpected "$@"
  case "$4" in
    repos/test-org/affect|"repos/$FIXTURE_REPO")
      [[ "$5" == --jq && "$6" == *'.permissions.admin'* && "$6" == *'.default_branch'* && "$6" == *'.archived'* && "$6" == *'.full_name'* ]] || unexpected "$@"
      if [[ "$FIXTURE_ADMIN" == true && "$FIXTURE_BRANCH" == main && "$FIXTURE_ARCHIVED" == false ]]; then
        printf '%s\n' "$FIXTURE_REPO"
      fi
      ;;
    "repos/$FIXTURE_REPO/contents/app-config.ts?ref=main")
      [[ "$5 $6" == '-H Accept: application/vnd.github.raw+json' ]] || unexpected "$@"
      printf "export const appName = 'Affect'\nexport const appDomain = '%s'\n" "$FIXTURE_APP_DOMAIN"
      ;;
    "repos/$FIXTURE_REPO/actions/workflows/org-deploy.yml")
      [[ "$5 $6" == '--jq .state' ]] || unexpected "$@"
      [[ "$FIXTURE_WORKFLOW" != missing ]] || exit 1
      printf '%s\n' "$FIXTURE_WORKFLOW"
      ;;
    *) unexpected "$@" ;;
  esac
  exit 0
fi

[[ "$*" == *" --repo github.com/$FIXTURE_REPO" ]] || unexpected "$@"
case "$1 $2" in
  'variable list')
    [[ "$3 $4 $5" == '--json name,value --jq' && "$6" == *'@tsv'* ]] || unexpected "$@"
    for name in CLOUDFLARE_ACCOUNT_ID AFFECT_DEPLOY_CONTROLLER; do
      if [[ -f "$name" ]]; then
        printf '%s\t%s\n' "$name" "$(<"$name")"
      fi
    done
    ;;
  'secret list')
    [[ "$3 $4 $5 $6 $7 $8" == '--app actions --json name --jq .[].name' ]] || unexpected "$@"
    printf '%s\n' "$FIXTURE_SECRETS"
    ;;
  'secret set')
    [[ -t 0 && -t 1 ]] && ! printenv GH_PROMPT_DISABLED >/dev/null || unexpected "$@"
    [[ "$4 $5" == '--app actions' ]] || unexpected "$@"
    ;;
  'variable set')
    [[ "$4" == --body ]] || unexpected "$@"
    [[ "$3" == CLOUDFLARE_ACCOUNT_ID || "$3" == AFFECT_DEPLOY_CONTROLLER ]] || unexpected "$@"
    [[ "$3" != "$FIXTURE_REJECT_WRITE" ]] || exit 1
    printf '%s\n' "$5" > "$3"
    ;;
  *) unexpected "$@" ;;
esac
`

const git = `#!/bin/bash
[[ "$*" == 'remote get-url origin' ]] || exit 2
printf '%s\n' "$FIXTURE_ORIGIN"
`

const fixture = (options: Fixture = {}) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'affect-configure-deploy-'))
  const calls = path.join(directory, 'calls')

  directories.push(directory)
  writeFileSync(path.join(directory, 'gh'), github, { mode: 0o700 })
  writeFileSync(path.join(directory, 'git'), git, { mode: 0o700 })

  if (options.storedAccount !== undefined) {
    writeFileSync(path.join(directory, 'CLOUDFLARE_ACCOUNT_ID'), options.storedAccount)
  }

  if (options.storedController !== undefined) {
    writeFileSync(path.join(directory, 'AFFECT_DEPLOY_CONTROLLER'), options.storedController)
  }

  const run = (args: string[] = [], input = '', rejectWrite = '') => {
    writeFileSync(calls, '')

    const terminalArgs =
      platform === 'darwin'
        ? ['-q', '/dev/null', '/bin/bash', script, ...args]
        : ['-q', '-e', '-c', 'exec /bin/bash "$FIXTURE_SCRIPT"', '/dev/null']

    const result = spawnSync(
      '/bin/bash',
      options.terminal === true
        ? ['-c', 'exec script "$@" </dev/null', 'fixture', ...terminalArgs]
        : [script, ...args],
      {
        cwd: directory,
        env: {
          HOME: directory,
          PATH: `${directory}:/usr/bin:/bin`,
          GH_PROMPT_DISABLED: '1',
          FIXTURE_SCRIPT: script,
          FIXTURE_REPO: canonicalRepo,
          FIXTURE_ORIGIN: options.origin ?? 'git@github.com:test-org/affect.git',
          FIXTURE_ADMIN: globalThis.String(options.admin ?? true),
          FIXTURE_BRANCH: options.defaultBranch ?? 'main',
          FIXTURE_ARCHIVED: globalThis.String(options.archived ?? false),
          FIXTURE_APP_DOMAIN: options.appDomain ?? '',
          FIXTURE_WORKFLOW: options.workflow ?? 'active',
          FIXTURE_SECRETS: Array.join(options.secrets ?? requiredSecrets, '\n'),
          FIXTURE_REJECT_WRITE: rejectWrite,
          FIXTURE_PROMPT_MODE: options.promptMode ?? 'enabled',
        },
        input,
        encoding: 'utf-8',
        timeout: 5000,
      },
    )

    const commands = String.split(readFileSync(calls, 'utf-8'), '\n')
    const writes = Array.filter<string>(String.includes(' set '))(commands)

    return { ...result, commands, writes }
  }

  return { run }
}

const accountWrite = `variable set CLOUDFLARE_ACCOUNT_ID --body ${account} --repo github.com/${canonicalRepo}`
const controllerWrite = `variable set AFFECT_DEPLOY_CONTROLLER --body ${canonicalRepo} --repo github.com/${canonicalRepo}`

describe('deployment controller configuration', () => {
  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it.each(['https://github.com/test-org/affect.git', 'git@github.com:test-org/affect.git'])(
    'resolves the canonical GitHub repository from %s',
    (origin) => {
      const { run } = fixture({ origin, storedAccount: account, storedController: canonicalRepo })
      const result = run()

      expect(result).toMatchObject({ status: 0, stderr: '', writes: [] })
      expect(result.stdout).toContain(canonicalRepo)
      expect(result.commands).toContain(
        `api --hostname github.com repos/${canonicalRepo}/contents/app-config.ts?ref=main -H Accept: application/vnd.github.raw+json`,
      )
    },
  )

  it('records the Cloudflare account before enabling the controller and skips both on rerun', () => {
    const { run } = fixture({ origin: 'https://example.test/other/repo.git' })
    const result = run(['test-org/affect'], `${account}\n`)

    expect(result).toMatchObject({ status: 0, stderr: '', writes: [accountWrite, controllerWrite] })
    expect(run(['test-org/affect'])).toMatchObject({ status: 0, writes: [] })
  })

  it('reuses the saved account when activation fails and the operator retries', () => {
    const { run } = fixture()
    const first = run([], `${account}\n`, 'AFFECT_DEPLOY_CONTROLLER')

    expect(first).toMatchObject({ status: 1, writes: [accountWrite, controllerWrite] })
    expect(first.stderr).toContain('AFFECT_DEPLOY_CONTROLLER')
    expect(run()).toMatchObject({ status: 0, writes: [controllerWrite] })
  })

  it('leaves the controller inactive when saving the account fails', () => {
    const { run } = fixture()
    const result = run([], `${account}\n`, 'CLOUDFLARE_ACCOUNT_ID')

    expect(result).toMatchObject({ status: 1, writes: [accountWrite] })
    expect(result.stderr).toContain('CLOUDFLARE_ACCOUNT_ID')
  })

  it.each([
    {
      name: 'an untrusted origin',
      options: { origin: 'https://github.com.example.test/test-org/affect' },
      message: /OWNER\/REPO/u,
    },
    { name: 'a non-admin login', options: { admin: false }, message: /administer/u },
    {
      name: 'a non-main default branch',
      options: { defaultBranch: 'develop' },
      message: /default branch/u,
    },
    { name: 'an archived repository', options: { archived: true }, message: /administer/u },
    {
      name: 'an application repository',
      options: { appDomain: 'app.example.test' },
      message: /appDomain empty/u,
    },
    {
      name: 'a missing workflow',
      options: { workflow: 'missing' },
      message: /Deploy apps workflow/u,
    },
    {
      name: 'a disabled workflow',
      options: { workflow: 'disabled_manually' },
      message: /Enable the Deploy apps workflow/u,
    },
    {
      name: 'a conflicting controller',
      options: { storedController: 'another-org/Affect' },
      message: /conflicting AFFECT_DEPLOY_CONTROLLER/u,
    },
    {
      name: 'an invalid stored account',
      options: { storedAccount: 'malformed-account' },
      message: /32-character CLOUDFLARE_ACCOUNT_ID/u,
    },
  ])('refuses $name without writing settings', ({ options, message }) => {
    const { run } = fixture(options)
    const result = run([], `${account}\n`)

    expect(result).toMatchObject({ status: 1, writes: [] })
    expect(result.stderr).toMatch(message)
  })

  it.each([
    { name: 'empty stdin', input: '', message: /Enter a Cloudflare account ID/u },
    {
      name: 'malformed stdin',
      input: 'invalid-account\n',
      message: /32-character CLOUDFLARE_ACCOUNT_ID/u,
    },
  ])('rejects $name without writing settings', ({ input, message }) => {
    const { run } = fixture()
    const result = run([], input)

    expect(result).toMatchObject({ status: 1, writes: [] })
    expect(result.stderr).toMatch(message)
  })

  it('requires a terminal for any missing deployment secret', () => {
    const { run } = fixture({ secrets: ['DEPLOY_GITHUB_TOKEN', 'CLOUDFLARE_API_TOKEN'] })
    const result = run([], `${account}\n`)

    expect(result).toMatchObject({ status: 1, writes: [] })
    expect(result.stderr).toContain('Run from a terminal to set CONVEX_ACCESS_TOKEN')
  })

  it('enables the GitHub CLI password prompt even when the parent disables it', () => {
    const { run } = fixture({ terminal: true, storedAccount: account, secrets: [] })

    const expectedWrites = Array.map(
      (secret: string) => `secret set ${secret} --app actions --repo github.com/${canonicalRepo}`,
    )(requiredSecrets)

    expect(run()).toMatchObject({ status: 0, writes: [...expectedWrites, controllerWrite] })
  })

  it('refuses to read secrets when GitHub CLI prompts are disabled in its config', () => {
    const { run } = fixture({
      terminal: true,
      storedAccount: account,
      secrets: [],
      promptMode: 'disabled',
    })

    const result = run()

    expect(result.writes).toStrictEqual([])
    expect(result.stdout).toContain('gh config set prompt enabled')
  })

  it('requires the PIN email secret only when PIN access is requested', () => {
    const { run } = fixture({ storedAccount: account, storedController: canonicalRepo })
    const result = run(['--pin-access'])

    expect(result).toMatchObject({ status: 1, writes: [] })
    expect(result.stderr).toContain('Run from a terminal to set AFFECT_ACCESS_EMAILS')
    expect(run()).toMatchObject({ status: 0, writes: [] })
  })
})
