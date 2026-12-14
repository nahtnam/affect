import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { env } from 'node:process'
import { fileURLToPath } from 'node:url'
import { Array, Option, Record, Schema, String } from 'effect'
import { afterEach, describe, expect, it } from 'vitest'

const instances: string[] = []
const source = fileURLToPath(new URL('../', import.meta.url))
const accountId = String.repeat(32)('a')
const appId = 'efc9e8f3-bfa6-45d0-859d-6199258b4a50'
const stack = `affect-repo-${accountId}-42-105`
const legacyStack = `affect-org-${accountId}-42-105`
const project = 'affect-r2x'
const worker = `${project}-pr-12`
const domain = `${worker}.example.workers.dev`

const repo = {
  id: 105,
  full_name: 'test/affect',
  private: true,
  fork: false,
  default_branch: 'main',
}

const sha = String.repeat(40)('c')

const closed = {
  number: 12,
  state: 'closed',
  closed_at: '2026-01-02T12:34:56Z',
  head: { repo, sha },
  base: { repo, ref: 'main', sha },
}

const app = { id: appId, aud: 'audience', type: 'self_hosted', domain }

const deployment = {
  name: 'friendly-panda-123',
  projectId: 27,
  deploymentType: 'preview',
  isDefault: false,
  reference: 'preview/pr-12',
  deploymentUrl: 'https://friendly-panda-123.convex.cloud',
}

type FixtureFields = Record<string, Schema.Json>

const productionEmail = { APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN: 'fixture-delivery' }
const workerDelete = `DELETE /workers/scripts/${worker}`
const accessDelete = `DELETE /access/apps/${appId}`
const convexDelete = `POST /v1/deployments/${deployment.name}/delete`

// The actual CLI, state-store provisioning policy, planner, engine and close providers
// run against this in-process HTTP boundary. No request falls through to the network.
const offline = `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const data = JSON.parse(readFileSync('data.json', 'utf-8'))
const record = (line) => appendFileSync('calls', line + '\\n')
const persist = () => writeFileSync('data.json', JSON.stringify(data))
const ok = result => Response.json({success:true, result, errors:[], result_info:{total_pages:1,total_count:result.length ?? 1}})
const absent = (code, message) => Response.json({success:false,errors:[{code,message}]},{status:404})
const denied = () => Response.json({success:false,errors:[{code:9001,message:'denied'}]},{status:403})
globalThis.fetch = async (input, init) => {
  const req = new Request(input, init)
  const url = new URL(req.url)
  const path = url.pathname.replace('/client/v4/accounts/' + data.accountId, '')
  const method = req.method
  record(method + ' ' + path + url.search)
  if (process.env.CLOUDFLARE_API_TOKEN || process.env.CONVEX_ACCESS_TOKEN ||
      process.env.ALCHEMY_CLOUDFLARE_API_TOKEN || process.env.ALCHEMY_CONVEX_ACCESS_TOKEN ||
      process.env.APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN !== undefined || process.env.CLOUDFLARE_EMAIL_TOKEN !== undefined ||
      process.env.ALCHEMY_ACCESS_EMAILS || process.env.APP_SERVICE || process.env.GH_TOKEN) {
    throw new Error('Inherited provider token')
  }
  if (path === data.failedRead) {
    return Response.json({message:'fixture-private-response'}, {status:data.failedStatus})
  }
  if (path === '/repos/' + data.repository + '/pulls/12') return Response.json(data.live)
  if (path === '/v1/token_details') return Response.json({type:'teamToken',teamId:42})
  if (path === '/workers/subdomain') return ok({subdomain:'example'})
  if (path === '/workers/domains') return ok([])
  if (path === '/workers/scripts/affect-org-state/settings') {
    if (data.missing) return absent(10007,'missing worker')
    return ok({bindings:[{type:'plain_text',name:'ALCHEMY_STATE_STORE_VERSION',text:data.outdated?'7':'8'}]})
  }
  if (url.host === 'affect-org-state.example.workers.dev') {
    if (path === '/') return ok({})
    if (path === '/state/stacks') return Response.json([data.stack])
    if (path === '/state/stacks/' + data.legacyStack + '/stages') return Response.json(data.legacyStages ?? [])
    const prefix = '/state/stacks/' + data.stack
    if (path === prefix && method === 'DELETE' && url.search === '?stage=pr-12') return new Response(null,{status:204})
    if (!path.startsWith(prefix + '/stages/')) throw new Error('wrong stack')
    const [stage,kind,id] = path.slice((prefix + '/stages/').length).split('/')
    if (kind === 'replaced-resources') return Response.json([])
    if (kind === 'output') return Response.json({})
    const rows = data[stage]
    if (!id) return Response.json(Object.keys(rows))
    if (method === 'DELETE') { delete rows[id]; persist(); return new Response(null,{status:204}) }
    if (method === 'PUT') { rows[id] = await req.json(); persist() }
    return Response.json(rows[id] ?? null)
  }
  if (path === '/workers/scripts/' + data.worker && method === 'DELETE') {
    if (data.denyWorker) return denied()
    data.workerPresent = false; persist(); return ok({id:data.worker})
  }
  if (path === '/access/apps' && method === 'GET') {
    return ok(data.accessPresent ? [data.app] : [])
  }
  if (path === '/access/apps' && method === 'POST' || path === '/access/apps/' + data.app.id && method === 'PUT') {
    data.app = {...data.app,...await req.json()}
    data.accessPresent = true
    persist()
    return ok(data.app)
  }
  if (path === '/access/apps/' + data.app.id) {
    if (method === 'DELETE') {
      if (data.denyAccess) return denied()
      data.accessPresent = false; persist(); return ok({id:data.app.id})
    }
    return data.accessPresent ? ok(data.app) : absent(12135,'unknown_application')
  }
  if (path === '/v1/deployments/' + data.deployment.name) return data.backendPresent ?
    Response.json(data.deployment) : Response.json({code:'DeploymentNotFound'},{status:404})
  if (path === '/v1/deployments/' + data.deployment.name + '/delete' && method === 'POST') {
    data.backendPresent = false; persist(); return new Response(null,{status:204})
  }
  if (path === '/client/v4/zones') return ok([{id:'1'.repeat(32),account:{id:data.accountId},status:'active',name:'app.example.test'}])
  const mailPath = '/client/v4/zones/' + '1'.repeat(32) + '/email/sending/subdomains'
  if (method === 'POST' && path === mailPath) {
    data.mail = {tag:'mail-id',name:'mail.app.example.test',enabled:true,preview_enabled:false}
    persist()
    return ok(data.mail)
  }
  if (method === 'GET' && path === mailPath) return ok(data.mail ? [data.mail] : [])
  if (method === 'GET' && path === mailPath + '/mail-id') return ok(data.mail)
  throw new Error('Unexpected synthetic request ' + method + ' ' + path)
}
`

// Replace only expensive build and provisioning operations in the deploy fixture.
// Keep native state, Access, Email Sending, random values, dependencies and close providers.
const syntheticDeploy = `const fixture = (resource, create, lookup) => Layer.succeed(resource.Provider, {
    list: () => Effect.succeed([]),
    read: () => Effect.succeed(undefined),
    reconcile: ({news}) => Effect.sync(() => create(news)),
    delete: () => Effect.die(new Error('unexpected deploy deletion')),
    lookup,
  })
  const simulated = [
    fixture(Cloudflare.Access.IdentityProvider, undefined, () => Effect.succeed({identityProviderId:'test-idp'})),
    fixture(Cloudflare.Workers.Worker, news => ({
      workerName:news.name,workerId:'worker-id',accountId:target.accountId,url:'https://'+hostname,
    })),
    fixture(Convex.Project, news => ({ projectId:27,teamId:42,name:news.name,prodDeploymentName:'proud-cat-456'})),
    fixture(Convex.Deployment, news => ({
      projectId:news.project.projectId, type:news.type, previewName:news.name,
      name:target.production?'proud-cat-456':'friendly-panda-123',
      reference:target.production?'production':'preview/'+news.name,
      url:'https://test.convex.cloud',siteUrl:'https://test.convex.site',
    })),
  ]
`

const fixture = (overrides: FixtureFields = {}, repository = repo) => {
  const closure = {
    ...closed,
    head: { repo: repository, sha },
    base: { ...closed.base, repo: repository },
  }

  const root = mkdtempSync(path.join(tmpdir(), 'affect-alchemy-'))
  instances.push(root)

  const write = (name: string, value: string) => {
    writeFileSync(path.join(root, name), value)
  }

  const json = (name: string, value: FixtureFields) => {
    write(name, Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(value))
  }

  const calls = path.join(root, 'calls')
  symlinkSync(path.join(source, 'node_modules'), path.join(root, 'node_modules'))
  mkdirSync(path.join(root, '.alchemy/profiles/default/state-stores'), { recursive: true })
  mkdirSync(path.join(root, 'scripts'))

  for (const file of ['alchemy-env.ts', 'alchemy-target.ts', 'app-env-schema.ts']) {
    write(`scripts/${file}`, readFileSync(path.join(source, 'scripts', file), 'utf-8'))
  }

  symlinkSync(path.join(source, 'convex'), path.join(root, 'convex'))

  write(
    'app-env.ts',
    `import { Schema } from 'effect'
export const appEnv = {
  APP_SERVICE: {
    consumers: ['convex', 'worker'],
    stages: ['production', 'preview'],
    required: true,
    schema: Schema.Trim.check(Schema.isPattern(/^fixture-/u)),
  },
}`,
  )

  write('app-config.ts', "export const appDomain='app.example.test'; export const appName='Affect'")
  write('offline.ts', offline)
  write('alchemy.run.ts', "import './offline'\nexport { default } from './stack'")
  const stackSource = readFileSync(path.join(source, 'alchemy.run.ts'), 'utf-8')
  const providers = 'const providers = Layer.mergeAll('

  if (!String.includes(providers)(stackSource)) {
    throw new Error('Cannot substitute the offline deployment providers.')
  }

  write('.env', 'APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN=unexpected\n')
  json('.alchemy/version-check.json', { checkedAt: Date.now() })
  json('.alchemy/profiles/default/state-stores/cloudflare.json', {
    stores: {
      'affect-org-state': {
        accountId,
        authToken: 'synthetic',
        url: 'https://affect-org-state.example.workers.dev',
      },
    },
  })
  json('data.json', {
    accountId,
    stack,
    legacyStack,
    app,
    deployment,
    worker,
    repository: repository.full_name,
    live: closure,
    accessPresent: false,
    'pr-12': {},
    prod: {},
    ...overrides,
  })

  const run = (
    mode: 'close' | 'preview' | 'production' = 'close',
    settings: NodeJS.ProcessEnv = {},
    preflight = false,
    command = mode === 'close' ? ['destroy'] : ['deploy'],
  ) => {
    rmSync(calls, { force: true })
    const close = mode === 'close'
    write(
      'stack.ts',
      close
        ? stackSource
        : String.replace(providers, `${syntheticDeploy}${providers}...simulated,`)(stackSource),
    )
    const production = mode === 'production'
    const stage = production ? 'prod' : 'pr-12'
    const ref = mode === 'preview' ? 'refs/pull/12/merge' : 'refs/heads/main'
    json(
      'event.json',
      production
        ? { repository, ref, after: sha, deleted: false }
        : {
            repository,
            action: close ? 'closed' : 'opened',
            number: 12,
            pull_request: close ? closure : { ...closure, state: 'open', closed_at: null },
          },
    )

    const result = spawnSync(
      preflight ? 'bun' : 'bunx',
      [
        ...(preflight
          ? ['--no-env-file', '--preload', './offline.ts', 'stack.ts']
          : ['--no-install', 'alchemy']),
        ...command,
        '--no-input',
        '--yes',
        '--env-file',
        '/dev/null',
        '--stage',
        stage,
      ],
      {
        cwd: root,
        encoding: 'utf-8',
        timeout: 15_000,
        env: {
          HOME: root,
          PATH: env['PATH'],
          BUN_OPTIONS: '--no-env-file',
          CI: 'true',
          GITHUB_ACTIONS: 'true',
          ALCHEMY_TELEMETRY_DISABLED: '1',
          GITHUB_EVENT_NAME: {
            close: 'pull_request_target',
            production: 'push',
            preview: 'pull_request',
          }[mode],
          GITHUB_EVENT_PATH: path.join(root, 'event.json'),
          GITHUB_SHA: sha,
          GITHUB_REF: ref,
          GITHUB_REPOSITORY: repository.full_name,
          GITHUB_REPOSITORY_OWNER: 'test',
          GITHUB_REPOSITORY_ID: '105',
          ALCHEMY_STAGE: stage,
          ALCHEMY_CLOUDFLARE_ACCOUNT_ID: accountId,
          ALCHEMY_CLOUDFLARE_API_TOKEN: 'fixture-provisioning',
          ALCHEMY_CONVEX_ACCESS_TOKEN: 'fixture-team',
          ...(close ? { GH_TOKEN: 'synthetic' } : { APP_SERVICE: '  fixture-service  ' }),
          ...settings,
        },
      },
    )

    const requests = existsSync(calls)
      ? String.split(String.trim(readFileSync(calls, 'utf-8')), '\n')
      : []

    return {
      status: result.status,
      output: result.stdout + result.stderr,
      requests,
      changes: Array.filter<string>((line) => !String.startsWith('GET ')(line))(requests),
    }
  }

  const data = () =>
    Schema.decodeSync(Schema.fromJsonString(Schema.JsonObject))(
      readFileSync(path.join(root, 'data.json'), 'utf-8'),
    )

  return {
    run,
    data,
    update: (fields: FixtureFields) => {
      json('data.json', { ...data(), ...fields })
    },
  }
}

const withProduction = () => {
  const test = fixture()
  const result = test.run('production', productionEmail)
  expect(result.status).toBe(0)

  return test
}

const withPreview = () => {
  const test = withProduction()
  const result = test.run('preview')
  expect(result.status).toBe(0)
  // Worker upload and Convex provisioning are simulated. Use their native delete providers.
  test.update({ workerPresent: true, backendPresent: true })

  return test
}

describe('Alchemy native lifecycle', () => {
  afterEach(() => {
    for (const root of instances.splice(0)) {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('protects production and routes the generated sender and delivery token only to Convex', () => {
    const test = fixture()
    const settings = { ...productionEmail, CLOUDFLARE_EMAIL_TOKEN: 'fixture-old' }
    const first = test.run('production', settings)
    expect(first.status).toBe(0)
    const { prod } = test.data()
    const protectedResource = { removalPolicy: 'protect' }
    expect(prod).toMatchObject({
      Project: { ...protectedResource, props: { name: project } },
      Mail: {
        ...protectedResource,
        props: { name: 'mail.app.example.test', previewEnabled: false },
        downstream: ['Backend'],
      },
      AuthSecret: protectedResource,
      Backend: {
        ...protectedResource,
        props: {
          type: 'prod',
          env: {
            EMAIL_FROM: 'auth@mail.app.example.test',
            CLOUDFLARE_API_TOKEN: { __redacted__: 'fixture-delivery' },
            APP_SERVICE: { __redacted__: 'fixture-service' },
            SITE_URL: 'https://app.example.test',
            TRUSTED_ORIGINS: 'https://app.example.test',
          },
        },
      },
      Website: {
        ...protectedResource,
        props: {
          name: project,
          workersDev: { enabled: false, previewsEnabled: false },
          domain: { name: 'app.example.test' },
          env: {
            VITE_CONVEX_URL: 'https://test.convex.cloud',
            VITE_CONVEX_SITE_URL: 'https://test.convex.site',
          },
        },
      },
    })
    const rows = Schema.decodeUnknownSync(Schema.JsonObject)(prod)
    expect(Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(rows['Website'])).not.toMatch(
      /fixture-delivery|fixture-old|EMAIL_FROM/u,
    )
    const repeat = test.run('production', settings)
    expect([repeat.status, test.data()['prod']]).toStrictEqual([0, prod])
    expect(repeat.output).not.toMatch(/fixture-service|fixture-delivery/u)
  }, 20_000)

  it('uses the production project and requires Access before exposing the preview Worker', () => {
    const test = withProduction()
    const { prod } = test.data()

    const first = test.run('preview', {
      ...productionEmail,
      PUBLIC_PREVIEW: 'TRUE',
      CLOUDFLARE_EMAIL_TOKEN: 'fixture-old',
    })

    expect([first.status, first.output]).toStrictEqual([
      0,
      expect.stringContaining(`siteUrl: 'https://${domain}'`),
    ])
    const preview = Schema.decodeUnknownSync(Schema.JsonObject)(test.data()['pr-12'])
    expect(Array.sort(Record.keys(preview), String.Order)).toStrictEqual([
      'AuthSecret',
      'Backend',
      'PreviewAccess',
      'Website',
    ])
    expect(preview).toMatchObject({
      Backend: {
        removalPolicy: 'destroy',
        downstream: ['Website'],
        props: {
          type: 'preview',
          name: 'pr-12',
          project: { projectId: 27 },
          env: {
            APP_SERVICE: { __redacted__: 'fixture-service' },
            PREVIEW_EMAIL_DELIVERY_DISABLED: 'true',
            EMAIL_FROM: '',
            CLOUDFLARE_API_TOKEN: { __redacted__: '' },
            SITE_URL: `https://${domain}`,
            TRUSTED_ORIGINS: `https://${domain}`,
          },
        },
      },
      Website: {
        props: {
          name: worker,
          workersDev: { enabled: true, previewsEnabled: false },
          env: {
            APP_SERVICE: { __redacted__: 'fixture-service' },
            VITE_SITE_URL: `https://${domain}`,
          },
        },
      },
      PreviewAccess: {
        props: {
          domain,
          policies: [{ decision: 'allow', include: [{ cloudflareAccountMember: accountId }] }],
        },
        downstream: ['Website'],
      },
    })
    expect(test.data()['prod']).toStrictEqual(prod)
  }, 20_000)

  it('bypasses Access only on explicit opt-in and restores the private policy', () => {
    const test = withPreview()
    const { app: privateApp } = test.data()
    expect(privateApp).toMatchObject({ domain, policies: [{ decision: 'allow' }] })
    const bypass = test.run('preview', { PUBLIC_PREVIEW: 'true' })
    expect(bypass.status).toBe(0)
    expect(test.data()['app']).toMatchObject({
      policies: [{ decision: 'bypass', include: [{ everyone: {} }] }],
    })
    const restore = test.run('preview')
    expect([restore.status, test.data()['app']]).toStrictEqual([0, privateApp])
  }, 30_000)

  it('closes only the requested stage, deleting the Worker before Access and Convex', () => {
    const test = withPreview()
    const { prod } = test.data()
    const result = test.run('close', { ...productionEmail, CLOUDFLARE_EMAIL_TOKEN: 'fixture-old' })

    const position = (operation: string) =>
      Option.getOrThrow(Array.findFirstIndex(result.requests, String.startsWith(operation)))

    expect(result.status).toBe(0)
    expect(position(accessDelete)).toBeGreaterThan(position(workerDelete))
    expect(position(convexDelete)).toBeGreaterThan(position(workerDelete))
    expect(test.data()).toMatchObject({
      prod,
      workerPresent: false,
      accessPresent: false,
      backendPresent: false,
    })
    expect(test.data()['pr-12']).toStrictEqual({})
  }, 30_000)

  it('preserves Access and Convex when Worker deletion fails and retries on close', () => {
    const test = withPreview()
    test.update({ denyWorker: true })
    const result = test.run()
    expect(result.status).toBe(1)
    expect(result.requests).toContainEqual(expect.stringContaining(workerDelete))
    expect(result.requests).not.toContainEqual(
      expect.stringMatching(/DELETE \/access\/apps|POST \/v1\/deployments/u),
    )
    expect(test.data()).toMatchObject({
      workerPresent: true,
      accessPresent: true,
      backendPresent: true,
      'pr-12': {
        Website: { status: 'deleting' },
        PreviewAccess: { attr: { applicationId: appId } },
      },
    })
    test.update({ denyWorker: false })
    const retry = test.run()
    expect([retry.status, test.data()['pr-12']]).toStrictEqual([0, {}])
  }, 30_000)

  it('leaves Access behind when the native provider swallows a 403 after Worker deletion', () => {
    const test = withPreview()
    test.update({ denyAccess: true })
    const result = test.run()
    expect(result.status).toBe(0)
    expect(result.requests).toContain(accessDelete)
    expect(test.data()).toMatchObject({
      workerPresent: false,
      accessPresent: true,
      backendPresent: false,
    })
    expect(test.data()['pr-12']).toStrictEqual({})
  }, 30_000)

  it('refuses to adopt an existing Access app for the same preview hostname', () => {
    const test = withProduction()
    test.update({ accessPresent: true })
    const result = test.run('preview')
    expect([result.status, result.changes]).toStrictEqual([1, []])
    expect(result.output).toContain("Cannot adopt resource 'PreviewAccess'")
  }, 20_000)

  it('requires the production project reference before any preview writes', () => {
    const result = fixture().run('preview')
    expect([result.status, result.changes]).toStrictEqual([1, []])
    expect(result.requests).toContain(`GET /state/stacks/${stack}/stages/prod/resources/Project`)
    expect(result.output).toContain('InvalidReferenceError')
  }, 20_000)

  it.each([
    { mode: 'production', legacy: 'pr-99' },
    { mode: 'preview', legacy: 'prod' },
    { mode: 'close', legacy: 'pr-99' },
  ] as const)(
    'blocks $mode for another legacy stage even after a repository rename',
    ({ mode, legacy }) => {
      const test = fixture({ legacyStages: [legacy] }, { ...repo, full_name: 'test/renamed' })
      const result = test.run(mode, productionEmail)
      expect(result.status).toBe(1)
      expect(result.requests).toContain(`GET /state/stacks/${legacyStack}/stages`)
      expect(result.output).toContain('Legacy Affect deployment state exists')
      expect(result.changes).toStrictEqual([])
    },
    20_000,
  )

  it.each([
    { mode: 'production', command: ['destroy'] },
    { mode: 'production', command: ['deploy', '--adopt'] },
    { mode: 'preview', command: ['deploy', '--adopt'] },
  ] as const)(
    'rejects unexpected native commands before network access %#',
    ({ mode, command }) => {
      const result = fixture().run(mode, productionEmail, false, [...command])
      expect([result.status, result.requests]).toStrictEqual([1, []])
      expect(result.output).toContain('Expected an authorized GitHub Actions event')
    },
    20_000,
  )

  it.each([
    { mode: 'production', input: { GITHUB_REF: 'refs/heads/feature' } },
    { mode: 'production', input: { GITHUB_SHA: String.repeat(40)('b') } },
    { mode: 'preview', input: { ALCHEMY_STAGE: 'pr-13' } },
    { mode: 'preview', input: { GITHUB_REF: 'refs/pull/13/merge' } },
    { mode: 'close', input: { GITHUB_REF: 'refs/pull/12/merge' } },
    { mode: 'close', input: { GITHUB_REPOSITORY_ID: '106' } },
  ] as const)('rejects a mismatched $mode event or stage before reads %#', ({ mode, input }) => {
    const result = fixture().run(mode, { ...productionEmail, ...input }, true)
    expect([result.status, result.requests]).toStrictEqual([1, []])
    expect(result.output).toContain('Expected an authorized GitHub Actions event')
  })

  it.each([
    { ...repo, private: false },
    { ...repo, fork: true },
  ])(
    'keeps public repositories and forks on checks only %#',
    (repository) => {
      for (const mode of ['production', 'preview', 'close'] as const) {
        const result = fixture({}, repository).run(mode, productionEmail, true)
        expect([result.status, result.requests]).toStrictEqual([1, []])
        expect(result.output).toContain('Expected an authorized GitHub Actions event')
      }
    },
    20_000,
  )

  it.each(['preview', 'close'] as const)(
    'refuses missing and outdated stores under --yes on %s',
    (mode) => {
      for (const state of [{ missing: true }, { outdated: true }]) {
        const result = fixture(state).run(mode)
        expect(result.status).toBe(1)
        expect(result.output).toContain('affect-org-state')
        expect(result.output).toMatch(/not found|out of date/u)
        expect(result.requests).toContain('GET /workers/scripts/affect-org-state/settings')
        expect(result.changes).toStrictEqual([])
      }
    },
    30_000,
  )

  it('validates close inputs without any provider or GitHub requests', () => {
    const test = fixture()
    const missing = test.run('close', { GH_TOKEN: undefined }, true)
    const valid = test.run('close', {}, true)
    expect([missing.status, missing.requests, missing.output]).toStrictEqual([
      1,
      [],
      expect.stringContaining('Set GH_TOKEN'),
    ])
    expect([valid.status, valid.requests]).toStrictEqual([0, []])
  }, 20_000)

  it('requires a matching live closure before provider or state access', () => {
    for (const live of [
      { ...closed, state: 'open', closed_at: null },
      { ...closed, head: { ...closed.head, sha: String.repeat(40)('b') } },
      { ...closed, closed_at: '2026-01-03T12:34:56Z' },
      { ...closed, head: { ...closed.head, repo: { id: 106 } } },
    ]) {
      const result = fixture({ live }).run()
      expect(result.status).toBe(1)
      expect(result.requests).toStrictEqual(['GET /repos/test/affect/pulls/12'])
    }
  }, 30_000)

  it('checks a close against the original GitHub repository path', () => {
    const result = fixture({ 'pr-12': {} }, { ...repo, full_name: 'test/Shop_Web' }).run()

    expect(result.status).toBe(0)
    expect(result.requests[0]).toBe('GET /repos/test/Shop_Web/pulls/12')
  })

  it.each([
    ['close', '/repos/test/affect/pulls/12', 403, 'api.github.com', 'Check the configured token'],
    ['close', '/repos/test/affect/pulls/12', 503, 'api.github.com', 'Rerun the same job'],
    ['preview', '/workers/subdomain', 429, 'api.cloudflare.com', 'Rerun the same job'],
    ['preview', '/workers/subdomain', 403, 'api.cloudflare.com', 'Check the configured token'],
    ['preview', '/workers/subdomain', 404, 'api.cloudflare.com', 'Check the workers.dev subdomain'],
    ['preview', '/v1/token_details', 401, 'api.convex.dev', 'Check the configured token'],
  ] as const)(
    'reports a failed %s identity read on %s (HTTP %i) before changes',
    (mode, failedRead, failedStatus, service, guidance) => {
      const result = fixture({ failedRead, failedStatus }).run(mode)

      expect([
        result.status,
        result.changes,
        String.includes('Check the workers.dev subdomain')(result.output),
      ]).toStrictEqual([1, [], failedStatus === 404])
      expect(result.requests.at(-1)).toBe(`GET ${failedRead}`)
      expect(result.output).toContain(`${service} (HTTP ${failedStatus})`)
      expect(result.output).toContain(guidance)
      expect(result.output).not.toMatch(
        /fixture-private-response|synthetic|fixture-provisioning|fixture-team/u,
      )
    },
    20_000,
  )

  it('rejects missing production inputs before the first network read', () => {
    const result = fixture().run('production')
    expect(result.status).toBe(1)
    expect(result.output).toContain('APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN')
    expect(result.requests).toStrictEqual([])
  }, 20_000)

  it.each([
    [
      'ALCHEMY_CLOUDFLARE_ACCOUNT_ID',
      { ALCHEMY_CLOUDFLARE_ACCOUNT_ID: undefined, CLOUDFLARE_ACCOUNT_ID: accountId },
    ],
    [
      'ALCHEMY_CLOUDFLARE_API_TOKEN',
      { ALCHEMY_CLOUDFLARE_API_TOKEN: undefined, CLOUDFLARE_API_TOKEN: 'fixture-old' },
    ],
    [
      'ALCHEMY_CONVEX_ACCESS_TOKEN',
      { ALCHEMY_CONVEX_ACCESS_TOKEN: undefined, CONVEX_ACCESS_TOKEN: 'fixture-old' },
    ],
    [
      'APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN',
      {
        APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN: undefined,
        CLOUDFLARE_EMAIL_TOKEN: 'fixture-old',
        AFFECT_EMAIL_TOKEN: 'fixture-old',
        CLOUDFLARE_API_TOKEN: 'fixture-old',
      },
    ],
    [
      'separate APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN',
      { APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN: 'fixture-provisioning' },
    ],
  ] as const)('rejects legacy or shared credentials and requires %s', (message, override) => {
    const result = fixture().run('production', { ...productionEmail, ...override }, true)

    expect([result.status, result.requests]).toStrictEqual([1, []])
    expect(result.output).toContain(message)
    expect(result.output).not.toMatch(/fixture-old|fixture-provisioning/u)
  })

  it('validates application secrets before first-run state setup or a preview write', () => {
    for (const mode of ['production', 'preview'] as const) {
      const test = fixture({ missing: true })

      for (const value of ['', 'invalid-secret']) {
        const result = test.run(mode, {
          ...(mode === 'production' && productionEmail),
          APP_SERVICE: value,
        })

        expect(result.status).toBe(1)
        expect(result.output).toContain(`APP_${String.toUpperCase(mode)}_SERVICE`)
        expect(result.output).not.toContain('invalid-secret')
        expect(result.requests).toStrictEqual([])
      }
    }
  }, 30_000)

  it('validates production inputs without opening any provider connection', () => {
    const test = fixture({ missing: true })
    const valid = test.run('production', productionEmail, true)

    expect([valid.status, valid.requests]).toStrictEqual([0, []])

    const stale = test.run(
      'production',
      { ...productionEmail, APP_OLD_SERVICE: 'unexpected' },
      true,
    )

    expect([stale.status, stale.requests]).toStrictEqual([1, []])
    expect(stale.output).toContain('Unexpected application secret')
  }, 20_000)
})
