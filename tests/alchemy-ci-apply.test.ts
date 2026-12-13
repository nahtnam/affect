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
const stack = `affect-org-${accountId}-42-105`
const worker = 'affect-pr-12'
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

const row = (
  fqn: string,
  resourceType: string,
  props: FixtureFields,
  attr: FixtureFields,
  downstream: string[] = [],
) => ({
  fqn,
  logicalId: fqn,
  resourceType,
  status: 'created',
  downstream,
  props,
  attr,
  instanceId: `instance-${fqn}`,
  providerVersion: 0,
  bindings: [],
  removalPolicy: 'destroy',
})

const project = row(
  'Project',
  'Convex.Project',
  { name: 'affect' },
  { projectId: 27, teamId: 42, name: 'affect', prodDeploymentName: 'proud-cat-456' },
)

const backend = row(
  'Backend',
  'Convex.Deployment',
  { type: 'preview', name: 'pr-12', project: { projectId: 27 } },
  {
    type: 'preview',
    name: deployment.name,
    projectId: 27,
    previewName: 'pr-12',
    reference: deployment.reference,
  },
  ['Website'],
)

const access = row(
  'PreviewAccess',
  'Cloudflare.Access.Application',
  { type: app.type, domain },
  { ...app, accountId, applicationId: app.id },
  ['Website'],
)

const website = row(
  'Website',
  'Cloudflare.Worker',
  { name: worker },
  { workerName: worker, workerId: 'worker-id', accountId },
)

const secret = row('AuthSecret', 'Alchemy.Random', {}, { text: { __redacted__: 'synthetic' } }, [
  'Backend',
])

const productionEmail = { APP_PRODUCTION_CLOUDFLARE_EMAIL_TOKEN: 'fixture-delivery' }
const stageRows = { Website: website, PreviewAccess: access, Backend: backend, AuthSecret: secret }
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
  if (path === '/repos/test/affect/pulls/12') {
    const live = data.live
    if (data.reopen) data.live = {...live,state:'open',closed_at:null}
    return Response.json(live)
  }
  if (path === '/v1/token_details') return Response.json({type:'teamToken',teamId:42})
  if (path === '/v1/projects/27/list_deployments' && url.search === '?deploymentType=prod&isDefault=true')
    return Response.json([{projectId:27,name:'proud-cat-456',deploymentType:'prod',isDefault:true,reference:'production',...data.production}])
  if (path === '/workers/subdomain') return ok({subdomain:'example'})
  if (path === '/workers/domains') return ok(data.domains ?? [])
  if (path === '/workers/scripts/affect-org-state/settings') {
    if (data.missing) return absent(10007,'missing worker')
    return ok({bindings:[{type:'plain_text',name:'ALCHEMY_STATE_STORE_VERSION',text:data.outdated?'7':'8'}]})
  }
  if (url.host === 'affect-org-state.example.workers.dev') {
    if (path === '/') return ok({})
    if (path === '/state/stacks') return Response.json([data.stack])
    const prefix = '/state/stacks/' + data.stack
    if (path === prefix && method === 'DELETE' && url.search === '?stage=pr-12') return new Response(null,{status:204})
    if (!path.startsWith(prefix + '/stages/')) throw new Error('wrong stack')
    const [stage,kind,id] = path.slice((prefix + '/stages/').length).split('/')
    if (kind === 'replaced-resources') return Response.json(data.pending ?? [])
    if (kind === 'output') return Response.json({})
    const rows = data[stage]
    if (!id) return Response.json(Object.keys(rows))
    if (method === 'DELETE') { delete rows[id]; persist(); return new Response(null,{status:204}) }
    if (method === 'PUT') { rows[id] = await req.json(); persist() }
    return Response.json(rows[id] ?? null)
  }
  const tags = ['alchemy:stack:'+data.stack,'alchemy:stage:pr-12','alchemy:id:Website']
  if (path === '/workers/scripts') {
    return ok([{id:data.worker,tag:'worker-id',tags:data.foreign ? [] : tags}])
  }
  if (path === '/workers/scripts/' + data.worker + '/subdomain' || path === '/workers/scripts/' + data.worker + '/settings')
    return data.workerPresent ? ok({enabled:true,previews_enabled:false,bindings:[],tags}) : absent(10007,'missing worker')
  if (path === '/workers/scripts/' + data.worker && method === 'DELETE') {
    if (data.denyWorker) return denied()
    data.workerPresent = !!data.keepWorker; persist(); return ok({id:data.worker})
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
    if (data.denyConvex) return denied()
    data.backendPresent = false; persist(); return new Response(null,{status:204})
  }
  if (path === '/client/v4/zones') return ok([{id:'1'.repeat(32),account:{id:data.accountId},status:'active',name:'app.example.test'}])
  const mailPath = '/client/v4/zones/' + '1'.repeat(32) + '/email/sending/subdomains'
  const ownMail = { tag:'mail-id', name:'mail.app.example.test', enabled:true, preview_enabled:false }
  const foreignMail = { ...ownMail, tag:'foreign-mail-id', preview_enabled:true }
  if (method === 'POST' && path === mailPath) {
    data.mail = ownMail; persist(); return ok(data.mail)
  }
  if (method === 'GET' && path === mailPath) return ok(data.foreignMail ? [foreignMail] : data.mail ? [data.mail] : [])
  if (method === 'GET' && path === mailPath + '/mail-id') {
    if (data.mailStatus) return Response.json({ detail:'fixture-private-response' }, { status:data.mailStatus })
    return data.foreignMail ? absent(2033, 'Sending Subdomain Not Found') : ok(data.mail)
  }
  if (method === 'PATCH' && path === mailPath + '/foreign-mail-id') return ok({ ...foreignMail, preview_enabled:false })
  if (path.endsWith('/dns_records')) return ok([])
  throw new Error('Unexpected synthetic request ' + method + ' ' + path)
}
`

// Replace only expensive build and provisioning operations in the deploy fixture.
// Keep native state, Access, Email Sending, random values, dependencies and close providers.
const syntheticDeploy = `const fixture = (resource, create, lookup) => Layer.succeed(resource.Provider, {
    list: () => Effect.succeed([]),
    read: () => Effect.succeed(undefined),
    diff: ({fqn}) => Effect.succeed({action:process.env.FIXTURE_UPDATE === fqn?'update':'noop'}),
    reconcile: ({news,fqn}) => process.env.FIXTURE_FAIL === fqn
      ? Effect.die(new Error('simulated provider failure'))
      : Effect.sync(() => create(news)),
    delete: () => Effect.die(new Error('unexpected deploy deletion')),
    lookup,
  })
  const simulated = [
    fixture(Cloudflare.Access.IdentityProvider, undefined, () => Effect.succeed({identityProviderId:'test-idp'})),
    fixture(Cloudflare.Workers.Worker, news => ({
      workerName:news.name,workerId:'worker-id',accountId:target.accountId,url:'https://'+hostname,
    })),
    fixture(Convex.Project, () => ({ projectId:27,teamId:42,name:'affect',prodDeploymentName:'proud-cat-456'})),
    fixture(Convex.Deployment, news => ({
      projectId:news.project.projectId, type:news.type, previewName:news.name,
      name:target.production?'proud-cat-456':'friendly-panda-123',
      reference:target.production?'production':'preview/'+news.name,
      url:'https://test.convex.cloud',siteUrl:'https://test.convex.site',
    })),
  ]
`

const fixture = (overrides: FixtureFields = {}) => {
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

  for (const file of [
    'alchemy-ci-apply.ts',
    'alchemy-close.ts',
    'alchemy-env.ts',
    'alchemy-target.ts',
    'app-env-schema.ts',
  ]) {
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
    app,
    deployment,
    worker,
    live: closed,
    workerPresent: true,
    accessPresent: true,
    backendPresent: true,
    'pr-12': stageRows,
    prod: { Project: project },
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
        : String.replace(
            'const providers = Layer.mergeAll(',
            `${syntheticDeploy}const providers = Layer.mergeAll(...simulated,`,
          )(stackSource),
    )
    const production = mode === 'production'
    const stage = production ? 'prod' : 'pr-12'
    const ref = mode === 'preview' ? 'refs/pull/12/merge' : 'refs/heads/main'
    json(
      'event.json',
      production
        ? { repository: repo, ref, after: sha, deleted: false }
        : {
            repository: repo,
            action: close ? 'closed' : 'opened',
            number: 12,
            pull_request: close ? closed : { ...closed, state: 'open', closed_at: null },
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
          GITHUB_REPOSITORY: repo.full_name,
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

describe('Alchemy native lifecycle', () => {
  afterEach(() => {
    for (const root of instances.splice(0)) {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it.each([
    {
      next: 'preview',
      deletesWorker: false,
      resourceCount: 4,
      rows: { Website: { status: 'updated' } },
    },
    { next: 'close', deletesWorker: true, resourceCount: 0, rows: {} },
  ] as const)(
    'resumes a native failed update of an owned Worker on $next',
    ({ next, deletesWorker, resourceCount, rows }) => {
      const test = fixture({
        workerPresent: false,
        accessPresent: false,
        'pr-12': {},
      })

      expect(test.run('preview').status).toBe(0)
      test.update({ workerPresent: true })

      const result = test.run('preview', { FIXTURE_UPDATE: 'Website', FIXTURE_FAIL: 'Website' })
      expect(result.status).toBe(1)
      expect(test.data()['pr-12']).toMatchObject({
        Website: {
          status: 'updating',
          attr: { workerId: 'worker-id' },
          old: { attr: { workerId: 'worker-id' } },
        },
      })

      const retry = test.run(next)

      const stage = Schema.decodeUnknownSync(Schema.JsonObject)(test.data()['pr-12'])

      expect({
        status: retry.status,
        deletesWorker: Array.some<string>(String.includes(workerDelete))(retry.requests),
        resourceCount: Record.keys(stage).length,
        rows: stage,
      }).toMatchObject({ status: 0, deletesWorker, resourceCount, rows })
    },
    20_000,
  )

  it('closes the exact stage through native deletes', () => {
    const test = fixture({
      workerPresent: false,
      accessPresent: false,
      backendPresent: false,
      'pr-12': {},
    })

    expect(test.run('preview').status).toBe(0)
    expect(test.data()['pr-12']).toMatchObject({
      PreviewAccess: { downstream: ['Website'] },
      Backend: { downstream: ['Website'] },
    })
    test.update({ workerPresent: true, backendPresent: true, app: { ...app, destinations: null } })

    const result = test.run('close', {
      ...productionEmail,
      CLOUDFLARE_EMAIL_TOKEN: 'fixture-old',
    })

    const position = (operation: string) =>
      Option.getOrThrow(Array.findFirstIndex(result.requests, String.startsWith(operation)))

    expect(result.status).toBe(0)
    expect(position(accessDelete)).toBeGreaterThan(position(workerDelete))
    expect(position(convexDelete)).toBeGreaterThan(position(workerDelete))
  }, 20_000)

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
    { mode: 'preview', next: 'preview', resourcesLeft: 4, deletesAccess: false },
    { mode: 'preview', next: 'close', resourcesLeft: 0, deletesAccess: true },
    { mode: 'production', next: 'production', resourcesLeft: 5, deletesAccess: false },
  ] as const)(
    'handles a failed first Worker build on $next when the Worker is absent',
    ({ mode, next, resourcesLeft, deletesAccess }) => {
      const production = mode === 'production'
      const stage = production ? 'prod' : 'pr-12'

      const test = fixture({
        workerPresent: false,
        accessPresent: false,
        'pr-12': {},
        ...(production && { worker: 'affect', prod: {} }),
      })

      const settings = production ? productionEmail : {}

      const first = test.run(mode, { ...settings, FIXTURE_FAIL: 'Website' })

      expect(first.status).toBe(1)
      expect(first.output).toContain('simulated provider failure')
      expect(test.data()[stage]).toMatchObject({ Website: { status: 'creating' } })

      const retry = test.run(next, settings)

      const rows = Schema.decodeUnknownSync(Schema.JsonObject)(test.data()[stage])
      expect({
        status: retry.status,
        resourcesLeft: Record.keys(rows).length,
        deletesAccess: Array.some<string>(String.includes(accessDelete))(retry.requests),
        deletesWorker: Array.some<string>(String.includes(workerDelete))(retry.requests),
        finished: Schema.is(Schema.Struct({ status: Schema.Literal('created') }))(rows['Website']),
      }).toStrictEqual({
        status: 0,
        resourcesLeft,
        deletesAccess,
        deletesWorker: false,
        finished: next !== 'close',
      })
      expect(retry.output).not.toMatch(/fixture-service|fixture-delivery/u)
    },
    30_000,
  )

  it.each(['preview', 'close'] as const)(
    'stops before writes on %s when the Worker exists without a completed checkpoint',
    (next) => {
      const test = fixture({
        workerPresent: false,
        accessPresent: false,
        'pr-12': {},
      })

      expect(test.run('preview', { FIXTURE_FAIL: 'Website' }).status).toBe(1)
      test.update({ workerPresent: true })

      const retry = test.run(next)

      expect([retry.status, retry.changes]).toStrictEqual([1, []])
      expect(retry.output).toContain('repair the state manually')
    },
    30_000,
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

  it.each([{ denyWorker: true }, { keepWorker: true }])(
    'keeps Access and Backend if the Worker delete fails or remains unconfirmed %#',
    (failure) => {
      const test = fixture(failure)
      const result = test.run()
      expect(result.status).toBe(1)
      expect(result.requests).toContainEqual(expect.stringContaining(workerDelete))
      expect(result.requests).not.toContainEqual(
        expect.stringMatching(/DELETE \/access\/apps|POST \/v1\/deployments/u),
      )
      expect(test.data()['pr-12']).toMatchObject({
        Website: { status: 'deleting' },
        PreviewAccess: access,
      })
      test.update({ keepWorker: false, denyWorker: false })
      const retry = test.run()
      expect([retry.status, Array.contains(accessDelete)(retry.requests)]).toStrictEqual([0, true])
    },
    30_000,
  )

  it('keeps failed Access and Convex IDs for an independent native retry', () => {
    const test = fixture({
      denyAccess: true,
      denyConvex: true,
      live: { ...closed, base: { ...closed.base, sha: String.repeat(40)('b') } },
    })

    const result = test.run()
    expect([
      result.status,
      Array.contains(accessDelete)(result.requests),
      Array.contains(convexDelete)(result.requests),
    ]).toStrictEqual([1, true, true])
    expect(test.data()['pr-12']).toMatchObject({
      PreviewAccess: { status: 'deleting', attr: { applicationId: app.id } },
      Backend: { status: 'deleting', attr: { name: deployment.name } },
    })
    test.update({ denyAccess: false, denyConvex: false })
    const retry = test.run()
    expect([
      retry.status,
      Array.contains(accessDelete)(retry.requests),
      Array.contains(convexDelete)(retry.requests),
    ]).toStrictEqual([0, true, true])
    expect(retry.requests).not.toContainEqual(expect.stringContaining(workerDelete))
    expect([test.data()['pr-12'], test.data()['prod']]).toStrictEqual([{}, { Project: project }])
  }, 30_000)

  it('directs a preview without a recorded project to the production deployment', () => {
    const result = fixture({ prod: {}, workerPresent: false, 'pr-12': {} }).run('preview')
    expect([result.status, result.changes]).toStrictEqual([1, []])
    expect(result.output).toContain('Check the production deployment on main')
  }, 20_000)

  it('requires manual reconciliation of a pending replacement before close', () => {
    const result = fixture({ pending: [{ ...backend, status: 'replaced' }] }).run()
    expect([result.status, result.changes]).toStrictEqual([1, []])
    expect(result.output).toContain('pending replacement. Reconcile the old and new resource IDs')
    expect(result.output).not.toContain(deployment.name)
  }, 20_000)

  it('blocks close when the live Worker has no Website entry in state', () => {
    const result = fixture({
      'pr-12': { PreviewAccess: access, Backend: backend, AuthSecret: secret },
    }).run()

    expect([result.status, result.changes]).toStrictEqual([1, []])
    expect(result.output).toContain('Verify its ID and ownership tags against Alchemy state')
    expect(result.output).not.toContain('worker-id')
  }, 20_000)

  it.each([
    { 'pr-12': { ...stageRows, PreviewProject: project } },
    { 'pr-12': { ...stageRows, Unexpected: { kind: 'action', status: 'ran' } } },
    { 'pr-12': { ...stageRows, Website: null } },
    {
      'pr-12': {
        ...stageRows,
        PreviewAccess: { ...access, status: 'updating', adopting: true, old: access },
      },
    },
    {
      'pr-12': {
        ...stageRows,
        Website: {
          ...website,
          status: 'updating',
          old: { ...website, attr: { ...website.attr, workerId: 'unrelated' } },
        },
      },
    },
    {
      'pr-12': {
        ...stageRows,
        Website: {
          ...website,
          status: 'updating',
          old: { ...website, props: { name: worker, namespace: 'foreign' } },
        },
      },
    },
    {
      'pr-12': {
        ...stageRows,
        Website: { ...website, attr: { ...website.attr, workerName: 'affect' } },
      },
    },
    { 'pr-12': { ...stageRows, Backend: { ...backend, removalPolicy: 'retain' } } },
    { deployment: { ...deployment, deploymentType: 'prod' } },
    { deployment: { ...deployment, projectId: 28 } },
    { deployment: { ...deployment, reference: 'preview/pr-13' } },
    {
      'pr-12': {
        ...stageRows,
        Website: { ...website, attr: { ...website.attr, workerId: 'unrelated' } },
      },
    },
    { app: { ...app, destinations: [{ type: 'public', uri: 'unrelated.example.test' }] } },
    { app: { ...app, domain: 'unrelated.example.test' } },
  ])(
    'refuses unknown or unsafe ownership before any delete %#',
    (settings) => {
      const result = fixture(settings).run()
      expect(result.status).toBe(1)
      expect(result.output).toContain('unowned Alchemy state')
      expect(result.changes).toStrictEqual([])
    },
    20_000,
  )

  it.each([{}, { workerPresent: false, 'pr-12': {} }])(
    'blocks a reopen during the identity check before the first deletion checkpoint %#',
    (settings) => {
      const result = fixture({ ...settings, reopen: true }).run()
      expect(result.status).toBe(1)
      expect(result.output).toContain('no longer matches this closure')
      expect(result.requests).toContain('GET /workers/scripts/affect-org-state/settings')
      expect(result.changes).toStrictEqual([])
    },
    20_000,
  )

  it.each([
    {
      'pr-12': {
        ...stageRows,
        Website: { ...website, props: { name: worker, namespace: 'foreign' } },
      },
    },
    { 'pr-12': { ...stageRows, PreviewAccess: { ...access, props: { type: 'warp' } } } },
    { accessPresent: false },
    { foreign: true },
  ])(
    'stops when preview identity drift would trigger replacement or adoption %#',
    (settings) => {
      const result = fixture(settings).run('preview')
      expect([result.status, result.changes]).toStrictEqual([1, []])
    },
    20_000,
  )

  it('refuses foreign preview state before apply', () => {
    const foreign = fixture({ 'pr-12': { ...stageRows, PreviewProject: project } }).run('preview')
    expect([
      foreign.status,
      String.includes('unowned Alchemy state')(foreign.output),
      foreign.changes,
    ]).toStrictEqual([1, true, []])

    const retained = fixture({
      'pr-12': { ...stageRows, Backend: { ...backend, removalPolicy: 'retain' } },
    }).run('preview')

    expect(retained.status).toBe(1)
    expect(retained.changes).toStrictEqual([])
  }, 30_000)

  it('rejects unknown production rows before changes', () => {
    const result = fixture({
      worker: 'affect',
      workerPresent: false,
      prod: { Project: project, Unknown: backend },
    }).run('production', productionEmail)

    expect(result.status).toBe(1)
    expect(result.output).toContain('unowned Alchemy state')
    expect(result.changes).toStrictEqual([])
  }, 20_000)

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

  it('refuses to retarget Email Sending after the recorded subdomain is replaced', () => {
    const test = fixture({ worker: 'affect', workerPresent: false, prod: {} })
    const first = test.run('production', productionEmail)
    expect(first.status).toBe(0)

    const prod = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.JsonObject))(
      test.data()['prod'],
    )

    const mail = prod['Mail']

    test.update({
      foreignMail: true,
      prod: { ...prod, Mail: { ...mail, status: 'updating', old: mail ?? {} } },
    })

    const retry = test.run('production', productionEmail)
    expect([retry.status, retry.changes]).toStrictEqual([1, []])
    expect(retry.requests).toContainEqual(
      expect.stringContaining('/email/sending/subdomains/mail-id'),
    )
    expect(retry.output).toContain('unowned Alchemy state')
    expect(retry.output).not.toContain('foreign-mail-id')
  }, 20_000)

  it.each([
    [401, 'Check the account and token permissions.'],
    [403, 'Check the account and token permissions.'],
    [429, 'Rerun the same job after the provider recovers.'],
    [503, 'Rerun the same job after the provider recovers.'],
  ] as const)(
    'reports verification HTTP %i without writes or response details',
    (mailStatus, hint) => {
      const test = fixture({ worker: 'affect', workerPresent: false, prod: {} })

      expect(test.run('production', productionEmail).status).toBe(0)
      test.update({ mailStatus })

      const retry = test.run('production', productionEmail)

      expect([retry.status, retry.changes]).toStrictEqual([1, []])
      expect(retry.output).toContain(`HTTP ${mailStatus}`)
      expect(retry.output).toContain(hint)
      expect(retry.output).not.toMatch(/fixture-private-response|unowned Alchemy state/u)
    },
    20_000,
  )

  it('protects all production resources and persists protection even on an unchanged plan', () => {
    const test = fixture({ worker: 'affect', workerPresent: false, prod: {} })
    const settings = { ...productionEmail, CLOUDFLARE_EMAIL_TOKEN: 'fixture-old' }
    const first = test.run('production', settings)
    expect(first.status).toBe(0)
    const { prod } = test.data()
    const expected = { removalPolicy: 'protect' }
    expect(prod).toMatchObject({
      Project: expected,
      Backend: {
        ...expected,
        props: { env: { CLOUDFLARE_API_TOKEN: { __redacted__: 'fixture-delivery' } } },
      },
      AuthSecret: expected,
      Website: expected,
      Mail: expected,
    })

    const rows = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.JsonObject))(prod)

    expect(Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(rows['Website'])).not.toMatch(
      /fixture-delivery|fixture-old/u,
    )
    test.update({ prod: { ...rows, Project: { ...rows['Project'], removalPolicy: 'retain' } } })
    const second = test.run('production', settings)
    expect([second.status, test.data()['prod']]).toStrictEqual([0, prod])

    test.update({ production: { name: 'another-app-123', lastDeployTime: 123 } })
    const moved = test.run('production', settings)
    expect([moved.status, moved.changes, test.data()['prod'], moved.output]).toStrictEqual([
      1,
      [],
      prod,
      expect.stringContaining('Compare the current default with the deployment recorded'),
    ])
  }, 30_000)

  it.each(['bypass', 'allow'])(
    'repairs an external %s for everyone on an unchanged private preview without repeat Access writes',
    (decision) => {
      const test = fixture({ workerPresent: false, accessPresent: false, 'pr-12': {} })
      expect(test.run('preview').status).toBe(0)
      const original = Schema.decodeUnknownSync(Schema.JsonObject)(test.data()['app'])
      expect(original).toMatchObject({ policies: [{ decision: 'allow' }] })
      test.update({
        app: { ...original, policies: [{ decision, include: [{ everyone: {} }] }] },
      })

      const accessWrites = Array.filter<string>(String.includes('/access/apps'))
      const repair = test.run('preview')
      expect([repair.status, accessWrites(repair.changes), test.data()['app']]).toStrictEqual([
        0,
        [`PUT /access/apps/${appId}`],
        original,
      ])

      const repeat = test.run('preview')
      expect([repeat.status, accessWrites(repeat.changes)]).toStrictEqual([0, []])
    },
    20_000,
  )

  it('deploys one named preview in the recorded project and restores private Access', () => {
    const test = fixture({ workerPresent: false, accessPresent: false, 'pr-12': {} })

    const first = test.run('preview', {
      ...productionEmail,
      PUBLIC_PREVIEW: 'TRUE',
      CLOUDFLARE_EMAIL_TOKEN: 'fixture-old',
    })

    expect(first.status).toBe(0)
    const privatePolicy = [{ decision: 'allow', include: [{ cloudflareAccountMember: accountId }] }]
    expect(test.data()['pr-12']).toMatchObject({
      Backend: {
        removalPolicy: 'destroy',
        props: {
          type: 'preview',
          name: 'pr-12',
          project: { projectId: 27 },
          env: {
            APP_SERVICE: { __redacted__: 'fixture-service' },
            PREVIEW_EMAIL_DELIVERY_DISABLED: 'true',
            EMAIL_FROM: '',
            CLOUDFLARE_API_TOKEN: { __redacted__: '' },
          },
        },
      },
      Website: { props: { env: { APP_SERVICE: { __redacted__: 'fixture-service' } } } },
      PreviewAccess: { props: { policies: privatePolicy }, downstream: ['Website'] },
    })
    expect(
      Array.sort(
        Record.keys(Schema.decodeUnknownSync(Schema.JsonObject)(test.data()['pr-12'])),
        String.Order,
      ),
    ).toStrictEqual(['AuthSecret', 'Backend', 'PreviewAccess', 'Website'])

    for (const settings of [{ PUBLIC_PREVIEW: 'false' }, {}]) {
      const bypass = test.run('preview', { PUBLIC_PREVIEW: 'true' })
      expect({ status: bypass.status, app: test.data()['app'] }).toMatchObject({
        status: 0,
        app: { policies: [{ decision: 'bypass', include: [{ everyone: {} }] }] },
      })

      const restore = test.run('preview', settings)
      expect({ status: restore.status, ...test.data() }).toMatchObject({
        status: 0,
        app: { policies: [{ decision: 'allow' }] },
        prod: { Project: project },
      })
    }
  }, 30_000)
})
