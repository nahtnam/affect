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
import { Array, Record, Schema, String } from 'effect'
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
let listedWorker = false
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
      process.env.ALCHEMY_ACCESS_EMAILS || process.env.APP_SECRET_00 || process.env.AFFECT_APP_SLOT_KEYS || process.env.GH_TOKEN) {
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
  if (path === '/v1/projects/27/list_deployments' && url.search === '?deploymentType=preview')
    return Response.json(data.backendPresent ? [{...data.deployment,previewIdentifier:'pr-12'}] : [])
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
    if (method === 'DELETE' && id === data.keepCheckpoint) return denied()
    if (method === 'DELETE') { delete rows[id]; persist(); return new Response(null,{status:204}) }
    if (method === 'PUT') { rows[id] = await req.json(); persist() }
    return Response.json(rows[id] ?? null)
  }
  const tags = ['alchemy:stack:'+data.stack,'alchemy:stage:pr-12','alchemy:id:Website']
  if (path === '/workers/scripts') {
    const tag = listedWorker && data.changedId ? 'another-id' : 'worker-id'
    listedWorker = true
    return ok([{id:data.worker,tag,tags:data.foreign ? [] : tags}])
  }
  if (path === '/workers/scripts/' + data.worker + '/subdomain' || path === '/workers/scripts/' + data.worker + '/settings')
    return data.workerPresent ? ok({enabled:true,previews_enabled:false,bindings:[],tags:data.unowned ? [] : tags}) : absent(10007,'missing worker')
  if (path === '/workers/scripts/' + data.worker && method === 'DELETE') {
    data.workerPresent = !!data.keepWorker; persist(); return ok({id:data.worker})
  }
  if (path === '/access/apps' && method === 'GET') {
    const page = Number(url.searchParams.get('page') ?? 1)
    const per_page = Number(url.searchParams.get('per_page') ?? 1000)
    const apps = data.accessApps ?? (data.accessPresent ? [data.app] : [])
    const result = apps.slice((page - 1) * per_page, page * per_page)
    const result_info = {page,per_page,count:result.length,total_count:apps.length,total_pages:Math.ceil(apps.length / per_page)}
    if (page === 2 && data.denyPage) return denied()
    return Response.json({success:true,errors:[],result,result_info:page === 2 ? {...result_info,...data.pageInfo} : result_info})
  }
  if (path === '/access/apps' && method === 'POST' || path === '/access/apps/' + data.app.id && method === 'PUT') {
    if (data.denyCreate) return Response.json({success:false,errors:[{code:9001,message:'invalid input'}]},{status:400})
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
  if (path.endsWith('/dns_records')) return ok([])
  throw new Error('Unexpected synthetic request ' + method + ' ' + path)
}
`

// Replace only expensive build and provisioning operations in the deploy fixture.
// Keep native state, Access, random values, dependencies, policy and close providers.
const syntheticDeploy = `const delayedAuthFailure = Layer.succeed(Alchemy.Random.Provider, {
    read: () => Effect.succeed(undefined),
    list: () => Effect.succeed([]),
    reconcile: () => Effect.sleep('10 millis').pipe(
      Effect.andThen(Effect.sync(() => JSON.parse(require('node:fs').readFileSync('data.json', 'utf8')))),
      Effect.repeat({ until: (data) => data['pr-12'].Backend?.propsIncomplete === true }),
      Effect.timeout('3 seconds'),
      Effect.andThen(Effect.die(new Error('simulated create failure')))
    ),
  })
  const fixture = (resource, create, lookup) => Layer.succeed(resource.Provider, {
    list: () => Effect.succeed([]),
    read: () => Effect.succeed(undefined),
    diff: () => Effect.succeed({action:process.env.FIXTURE_REPLACE==='true'?'replace':'noop'}),
    reconcile: ({news,fqn}) => process.env.FIXTURE_FAIL === fqn
      ? Effect.die(new Error('simulated create failure'))
      : Effect.sync(() => create(news)),
    delete: () => Effect.die(new Error('unexpected deploy deletion')),
    lookup,
  })
  const simulated = [
    fixture(Cloudflare.Access.IdentityProvider, undefined, () => Effect.succeed({identityProviderId:'test-idp'})),
    fixture(Cloudflare.Email.SendingSubdomain, news => ({ ...news, subdomainId:'mail-id' })),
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
          )(
            String.replace(
              'Alchemy.RandomProvider(),',
              "process.env.FIXTURE_FAIL === 'AuthSecret' ? delayedAuthFailure : Alchemy.RandomProvider(),",
            )(stackSource),
          ),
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
        close ? 'destroy' : 'deploy',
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
          ...(close
            ? { GH_TOKEN: 'synthetic' }
            : {
                AFFECT_APP_SLOT_KEYS: Schema.encodeSync(
                  Schema.fromJsonString(Schema.Array(Schema.String)),
                )(['SERVICE', ...Array.makeBy(15, () => '')]),
                APP_SECRET_00: '  fixture-service  ',
              }),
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

const interrupted = (mode: 'production' | 'preview', fail: string) => {
  const production = mode === 'production'

  const test = fixture({
    workerPresent: false,
    accessPresent: false,
    backendPresent: false,
    'pr-12': {},
    ...(production && { worker: 'affect', prod: {} }),
  })

  const settings = production ? productionEmail : {}
  const first = test.run(mode, { ...settings, FIXTURE_FAIL: fail })
  expect(first.status).toBe(1)
  expect(first.output).toContain('simulated create failure')
  const stage = production ? 'prod' : 'pr-12'

  const rows = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.JsonObject))(
    test.data()[stage],
  )

  expect(rows[fail]).toMatchObject({ status: 'creating' })
  expect(rows[fail]).not.toHaveProperty('attr')

  return { test, rows, stage, settings }
}

const interruptedAccess = () => {
  const test = fixture({
    workerPresent: false,
    backendPresent: false,
    accessPresent: false,
    denyCreate: true,
    'pr-12': {},
  })

  const first = test.run('preview')
  expect([first.status, Array.contains('POST /access/apps')(first.changes)]).toStrictEqual([
    1,
    true,
  ])
  expect(test.data()['pr-12']).toMatchObject({ PreviewAccess: { status: 'creating' } })

  return test
}

describe('Alchemy native lifecycle', () => {
  afterEach(() => {
    for (const root of instances.splice(0)) {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('closes the exact stage through native deletes', () => {
    const result = fixture({ app: { ...app, destinations: null } }).run('close', {
      ...productionEmail,
      CLOUDFLARE_EMAIL_TOKEN: 'fixture-old',
    })

    expect(result.status).toBe(0)
    expect(result.requests).toContain(accessDelete)
    expect(result.requests).toContain(convexDelete)
    expect(result.requests).toContainEqual(expect.stringContaining(workerDelete))
  }, 20_000)

  it.each([
    ['production', 'Mail'],
    ['production', 'Project'],
    ['production', 'Backend'],
    ['production', 'Website'],
    ['preview', 'Backend'],
    ['preview', 'Website'],
  ] as const)(
    'resumes a failed first %s %s through the native planner',
    (mode, fail) => {
      const { test, stage, settings } = interrupted(mode, fail)
      const retry = test.run(mode, settings)
      expect(retry.status).toBe(0)

      const expected = {
        status: 'created',
        removalPolicy: mode === 'production' ? 'protect' : 'destroy',
      }

      expect(test.data()[stage]).toMatchObject({ [fail]: expected, Website: expected })
      expect(retry.changes).not.toContainEqual(expect.stringMatching(/^DELETE /u))
    },
    20_000,
  )

  it.each(['preview', 'close'] as const)(
    'resumes an unstarted preview Backend during %s',
    (mode) => {
      const { test, rows } = interrupted('preview', 'AuthSecret')
      expect(rows['Backend']).toMatchObject({
        status: 'creating',
        propsIncomplete: true,
        props: { project: { projectId: project.attr['projectId'] }, env: { EMAIL_FROM: '' } },
      })
      expect(rows['Backend']).not.toHaveProperty('attr')
      expect(rows['Backend']).not.toHaveProperty('props.env.BETTER_AUTH_SECRET')

      test.update({ backendPresent: true })
      const ambiguous = test.run(mode)
      expect([ambiguous.status, ambiguous.changes]).toStrictEqual([1, []])

      test.update({ backendPresent: false })
      const retry = test.run(mode)
      const data = test.data()
      const remaining = Schema.decodeUnknownSync(Schema.JsonObject)(data['pr-12'])

      expect({
        status: retry.status,
        production: data['prod'],
        remaining: mode === 'preview' ? remaining['Backend'] : Record.keys(remaining),
        deletedDeployment: Array.contains(convexDelete)(retry.changes),
      }).toMatchObject({
        status: 0,
        production: { Project: project },
        remaining: mode === 'preview' ? { status: 'created' } : [],
        deletedDeployment: false,
      })
    },
    20_000,
  )

  it.each(['Backend', 'Website'])(
    'closes after a failed first preview %s and retries a denied Access delete',
    (fail) => {
      const { test } = interrupted('preview', fail)
      test.update({ denyAccess: true, backendPresent: fail === 'Website' })
      const close = test.run()
      expect([
        close.status,
        Array.contains(accessDelete)(close.changes),
        Array.contains(convexDelete)(close.changes),
      ]).toStrictEqual([1, true, fail === 'Website'])
      expect(test.data()['pr-12']).toMatchObject({
        PreviewAccess: { status: 'deleting', attr: { applicationId: appId } },
      })
      test.update({ denyAccess: false })
      const retry = test.run()
      expect([retry.status, Array.contains(accessDelete)(retry.changes)]).toStrictEqual([0, true])
      expect([test.data()['pr-12'], test.data()['prod']]).toStrictEqual([{}, { Project: project }])
      expect([...close.changes, ...retry.changes]).not.toContainEqual(
        expect.stringMatching(/affect-org-state|stages\/prod|DELETE \/workers\/scripts/u),
      )
    },
    30_000,
  )

  it('rechecks absence after a native attrless deleting checkpoint', () => {
    const { test } = interrupted('preview', 'Backend')
    test.update({ keepCheckpoint: 'Backend' })
    const close = test.run()
    expect(close.status).toBe(1)
    expect(test.data()['pr-12']).toMatchObject({ Backend: { status: 'deleting' } })
    test.update({ keepCheckpoint: null, backendPresent: true })
    const ambiguous = test.run()
    expect([ambiguous.status, ambiguous.changes]).toStrictEqual([1, []])
    test.update({ backendPresent: false })
    expect(test.run().status).toBe(0)
    expect(test.data()['pr-12']).toStrictEqual({})
  }, 30_000)

  it('refuses ambiguous and mismatched interrupted preview identities before writes', () => {
    const { test, rows } = interrupted('preview', 'Backend')
    const pending = rows['Backend']
    const props = Schema.decodeUnknownSync(Schema.JsonObject)(pending?.['props'])

    for (const patch of [
      { adopting: true },
      { adoptionBlocked: 'migrated-fqn' },
      { old: backend },
      { resourceType: 'Convex.Project' },
      { props: { ...props, project: { projectId: 28 } } },
      { props: { ...props, name: 'pr-13' } },
      { attr: { ...backend.attr, projectId: 28 } },
      { propsIncomplete: true },
    ]) {
      test.update({ 'pr-12': { ...rows, Backend: { ...pending, ...patch } } })
      const result = test.run('preview')
      expect([result.status, result.changes]).toStrictEqual([1, []])
    }

    test.update({ 'pr-12': rows, backendPresent: true })

    for (const mode of ['preview', 'close'] as const) {
      const result = test.run(mode)
      expect([result.status, result.changes]).toStrictEqual([1, []])
      expect(result.output).toContain(
        'Check this stage’s preview reference in the recorded project',
      )
      expect(result.output).not.toContain(deployment.name)
    }
  }, 30_000)

  it('refuses a changed default or an already deployed production Backend without state', () => {
    const { test, settings } = interrupted('production', 'Backend')

    for (const production of [{ name: 'another-app-123' }, { lastDeployTime: 123 }]) {
      test.update({ production })
      const retry = test.run('production', settings)
      expect([retry.status, retry.changes]).toStrictEqual([1, []])
      expect(retry.output).toContain('Check the recorded default and its deployment history')
      expect(retry.output).not.toMatch(/another-app-123|proud-cat-456|fixture-delivery/u)
    }
  }, 20_000)

  it('requires exact live ownership to recover an interrupted Worker on close', () => {
    const { test } = interrupted('preview', 'Website')
    test.update({ workerPresent: true })

    for (const reason of ['foreign', 'unowned', 'changedId']) {
      test.update({ [reason]: true })
      const refused = test.run()
      expect([refused.status, refused.changes]).toStrictEqual([1, []])
      test.update({ [reason]: false })
    }

    const close = test.run()
    expect(close.status).toBe(0)
    expect(close.changes).toContainEqual(expect.stringContaining(workerDelete))
    expect(test.data()['pr-12']).toStrictEqual({})
  }, 30_000)

  it('checks an interrupted Worker’s recorded attributes against the live ID', () => {
    const { test, rows } = interrupted('preview', 'Website')

    for (const attr of [
      { ...website.attr, workerId: 'another-id' },
      { ...website.attr, accountId: 'other' },
    ]) {
      test.update({
        workerPresent: true,
        'pr-12': { ...rows, Website: { ...rows['Website'], attr } },
      })
      const result = test.run('preview')
      expect([result.status, result.changes]).toStrictEqual([1, []])
    }

    test.update({ 'pr-12': { ...rows, Website: { ...rows['Website'], attr: website.attr } } })
    const retry = test.run('preview')
    expect(retry.status).toBe(0)
    expect(test.data()['pr-12']).toMatchObject({
      Website: { status: 'created', attr: website.attr },
    })
  }, 30_000)

  it('keeps an interrupted Access checkpoint if only the domain matches', () => {
    const test = interruptedAccess()
    test.update({ denyCreate: false, accessPresent: true })

    for (const mode of ['close', 'preview'] as const) {
      const ambiguous = test.run(mode)
      expect([ambiguous.status, ambiguous.changes]).toStrictEqual([1, []])
      expect(ambiguous.output).toContain('Check all application domains and destinations')
      expect(ambiguous.output).not.toContain(appId)
    }

    test.update({ accessPresent: false })
    const absent = test.run()
    expect(absent.status).toBe(0)
    expect(absent.changes).not.toContain(accessDelete)
    expect(test.data()['pr-12']).toStrictEqual({})
  }, 30_000)

  it('requires complete, collision-free Access pages to clear an interrupted checkpoint', () => {
    const test = interruptedAccess()
    const secondPage = 'GET /access/apps?page=2&per_page=1000'

    const firstPage = Array.makeBy(1000, (index) => ({
      type: 'self_hosted',
      domain: `other-${index}.example.test`,
      destinations: null,
    }))

    const accessApps = [
      ...firstPage,
      { type: 'warp', domain: null },
      {
        type: 'infrastructure',
        destinations: [{ type: 'private' }, { type: 'worker', uri: null }],
      },
    ]

    for (const overrides of [
      { accessApps: [...firstPage, { domain: 'other.test', destinations: [{ uri: domain }] }] },
      { accessApps: [...firstPage, { type: 'warp', domain: null, destinations: [{ uri: 42 }] }] },
      { accessApps: [...firstPage, {}] },
      { pageInfo: { page: 1 } },
      { pageInfo: { total_count: 1003 } },
    ]) {
      test.update({ accessApps, pageInfo: {}, ...overrides })
      const blocked = test.run()
      expect(blocked.requests).toContain(secondPage)
      expect([blocked.status, blocked.changes]).toStrictEqual([1, []])
      expect(blocked.output).toContain(
        'pageInfo' in overrides
          ? 'Retry when the full application list is available'
          : 'Check all application domains and destinations',
      )
    }

    test.update({ accessApps, pageInfo: {}, denyPage: true })
    const denied = test.run()
    expect(denied.requests).toContain(secondPage)
    expect([denied.status, denied.changes, denied.output]).toStrictEqual([
      1,
      [],
      expect.stringContaining('Verify that CI can read every page'),
    ])

    test.update({ denyPage: false })
    const absent = test.run()
    expect([absent.status, Array.contains(secondPage)(absent.requests)]).toStrictEqual([0, true])
    expect(absent.changes).not.toContain(accessDelete)
    expect(test.data()['pr-12']).toStrictEqual({})
  }, 30_000)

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

  it('never deletes Access while a Worker still exists and can retry the deleting row', () => {
    const test = fixture({ keepWorker: true })
    const result = test.run()
    expect(result.status).toBe(1)
    expect(result.requests).toContainEqual(expect.stringContaining(workerDelete))
    expect(result.requests).not.toContain(accessDelete)
    expect(test.data()['pr-12']).toMatchObject({
      Website: { status: 'deleting' },
      PreviewAccess: access,
    })
    test.update({ keepWorker: false })
    const retry = test.run()
    expect([retry.status, Array.contains(accessDelete)(retry.requests)]).toStrictEqual([0, true])
  }, 30_000)

  it('retains exact failed Access and Convex IDs independently and resumes owned updates', () => {
    const updating = { ...access, status: 'updating', old: access }

    const test = fixture({
      'pr-12': { ...stageRows, PreviewAccess: updating },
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
        Website: { ...website, attr: { ...website.attr, workerName: 'affect' } },
      },
    },
    { 'pr-12': { ...stageRows, Backend: { ...backend, removalPolicy: 'retain' } } },
    { deployment: { ...deployment, deploymentType: 'prod' } },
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
    'blocks a reopen during planning before the first deletion checkpoint %#',
    (settings) => {
      const result = fixture({ ...settings, reopen: true }).run()
      expect(result.status).toBe(1)
      expect(result.output).toContain('no longer matches this closure')
      expect(result.requests).toContain('GET /workers/scripts/affect-org-state/settings')
      expect(result.changes).toStrictEqual([])
    },
    20_000,
  )

  it('refuses replacement and foreign preview state before apply', () => {
    const replace = fixture().run('preview', { FIXTURE_REPLACE: 'true' })
    expect([
      replace.status,
      String.includes('RemovalPolicy.protect')(replace.output),
      replace.changes,
    ]).toStrictEqual([1, true, []])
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
          APP_SECRET_00: value,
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
      { ...productionEmail, AFFECT_APP_SLOT_KEYS: '["OLD_SERVICE"]' },
      true,
    )

    expect([stale.status, stale.requests]).toStrictEqual([1, []])
    expect(stale.output).toContain('AFFECT_APP_SLOT_KEYS must match the stage mapping')
  }, 20_000)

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
