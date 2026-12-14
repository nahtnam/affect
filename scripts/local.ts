import { Array as Arr, Predicate, Record, RegExp as Rx, Schema, String as Str } from 'effect'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import { createServer } from 'node:net'
import path from 'node:path'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'

process.umask(0o077)

const root = path.resolve(import.meta.dirname, '..')
const setup = path.resolve(root, '.setup.local')
const state = path.resolve(setup, 'anonymous')
const home = path.resolve(setup, 'home')
const cli = path.resolve(root, 'node_modules/convex/bin/main.js')
const runtime = path.resolve(state, 'runtime.json')
const deployment = path.join(state, '.convex/local/default')
const localDotenv = path.join(state, '.env.local')
const selectionFile = path.join(state, 'deployment.env')
const selection = ['--env-file', selectionFile]
const cache = path.join(home, '.cache/convex')
const versionFile = path.join(cache, 'backend-version')
const [action, argument] = process.argv.slice(2)

fs.mkdirSync(setup, { recursive: true })

if (
  !fs.lstatSync(setup).isDirectory() ||
  (fs.existsSync(state) && !fs.lstatSync(state).isDirectory())
) {
  throw new Error('Local state must be a checkout directory.')
}

// An OS-released transaction lock also serializes reset with a concurrent start.
const lock = new DatabaseSync(path.resolve(setup, 'anonymous.lock.sqlite'))

lock.exec('PRAGMA busy_timeout=180000; BEGIN IMMEDIATE')

const env: NodeJS.ProcessEnv = {
  PATH: process.env['PATH'],
  HOME: home,
  CONVEX_AGENT_MODE: 'anonymous',
  CONVEX_DISABLE_TELEMETRY: '1',
  CI: 'true',
  NODE_USE_ENV_PROXY: '1',
}

const networkSetting =
  /^(?:https?_proxy|all_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|NODE_USE_SYSTEM_CA)$/iu

for (const [name, value] of Record.toEntries(process.env)) {
  if (networkSetting.test(name)) {
    env[name] = value
  }
}

env['NO_PROXY'] =
  `${process.env['no_proxy'] ?? ''},${process.env['NO_PROXY'] ?? ''},localhost,.localhost,*.localhost,127.0.0.1,[::1],::1`

env['no_proxy'] = env['NO_PROXY']

const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const options = { cwd: state, env, encoding: 'utf-8' as const }

const run = (args: string[], input?: string) => {
  const result = spawnSync(process.execPath, [cli, ...args, ...selection], {
    ...options,
    input,
    stdio: ['pipe', 'pipe', 'inherit'],
  })

  assert.equal(result.status, 0, 'Convex command failed.')

  return Str.trim(result.stdout)
}

// The detached CLI leads its own process group. Match both its command and its PID.
const processPattern = `^${Rx.escape(process.execPath)} ${Rx.escape(cli)} dev `

const running = (pid: number) => {
  const match = spawnSync('pgrep', ['-g', String(pid), '-f', processPattern], { encoding: 'utf-8' })
  assert.ifError(match.error)

  return Str.trim(match.stdout) === String(pid)
}

// Convex detaches its --start command into a second process group. The backend
// command retains the checkout's database path even after the CLI crashes.
const localGroups = (pid?: number) => {
  const snapshot = spawnSync('ps', ['-axww', '-o', 'pid=,pgid=,command='], { encoding: 'utf-8' })
  assert.equal(snapshot.status, 0, 'Could not inspect local processes.')
  const groups = new Set<number>()
  const database = path.join(deployment, 'convex_local_backend.sqlite3')
  const log = path.join(state, 'dev.log')
  const vite = path.join(root, 'node_modules/vite/bin/vite.js')

  for (const line of Str.split(snapshot.stdout, '\n')) {
    const { member, group, command } =
      /^\s*(?<member>\d+)\s+(?<group>\d+)\s+(?<command>.+)$/u.exec(line)?.groups ?? {}

    if (member === undefined || command === undefined || Number(group) <= 1) {
      continue
    }

    const backend =
      Str.startsWith(`${cache}/binaries/`)(command) &&
      Str.includes('/convex-local-backend ')(command) &&
      Str.endsWith(` ${database}`)(command)

    if (backend) {
      assert.equal(Number(group), pid, 'Cannot establish ownership of the local backend group.')
    }

    if (
      backend ||
      (Number(member) === pid &&
        Number(group) === pid &&
        new RegExp(processPattern, 'u').test(command))
    ) {
      groups.add(Number(group))
    }

    if (
      member === group &&
      (command === `node --env-file=${localDotenv} ${vite}` || command === `node ${vite}`) &&
      fs.existsSync(log)
    ) {
      // A manually started Vite in the same checkout does not inherit this log.
      const writer = spawnSync('lsof', ['-a', '-p', member, '-d', '1', '-t', '--', log], {
        encoding: 'utf-8',
      })

      assert.ifError(writer.error)

      if (writer.status === 0 && Str.trim(writer.stdout) === member) {
        groups.add(Number(group))
      }
    }
  }

  return groups
}

const stop = async (pid?: number) => {
  const groups = localGroups(pid)

  for (const group of groups) {
    try {
      process.kill(-group, 'SIGTERM')
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) {
        throw error
      }
    }
  }

  for (const group of groups) {
    for (let attempt = 0; ; attempt += 1) {
      const members = spawnSync('pgrep', ['-g', String(group)], { encoding: 'utf-8' })

      if (members.status === 1) {
        break
      }

      assert.equal(members.status, 0, 'Could not inspect local process group.')
      assert.ok(attempt < 150, 'Local process group did not stop.')
      await sleep(100)
    }
  }

  fs.rmSync(runtime, { force: true })
}

const freePort = async () => {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()

  assert.ok(address !== null && !Predicate.isString(address), 'No loopback port available.')

  const { port } = address
  server.close()

  return port
}

const dev = ['dev', '--codegen', 'disable', '--typecheck', 'disable']
const seed = ['run', 'seed:populate']
const hostname = Str.slice(0, 16)(createHash('sha256').update(root).digest('hex'))

const shutdown = new AbortController()
let foregroundExit: Promise<unknown> | undefined

if (action === 'dev') {
  // Bun can receive a signal at its PID alone and exit without signaling this process.
  const parent = process.ppid

  const watchParent = async () => {
    // Started by PID 1 (a container entrypoint): there is no parent exit to watch for.
    if (parent === 1) {
      return
    }

    while (!shutdown.signal.aborted && process.ppid === parent) {
      await sleep(200, undefined, { ref: false })
    }

    shutdown.abort()
  }

  void watchParent()

  process.on('SIGINT', () => {
    shutdown.abort()
  })
  process.on('SIGTERM', () => {
    shutdown.abort()
  })
}

const initialize = async (stage: string) => {
  // Convex initializes the anonymous deployment and downloads its backend and dashboard
  // in an empty project. The app's functions are selected only after this exits.
  fs.mkdirSync(cache, { recursive: true })
  const downloadLock = new DatabaseSync(path.join(cache, 'setup.sqlite'))

  try {
    downloadLock.exec('PRAGMA busy_timeout=180000; BEGIN IMMEDIATE')

    const versionArgs = fs.existsSync(versionFile)
      ? ['--local-backend-version', fs.readFileSync(versionFile, 'utf-8')]
      : []

    const cloudPort = String(await freePort())
    const sitePort = String(await freePort())
    const ports = ['--local-cloud-port', cloudPort, '--local-site-port', sitePort]
    const warm = [cli, ...dev, ...versionArgs, ...ports, '--start', 'kill -INT "$PPID"']

    const result = spawnSync(process.execPath, warm, {
      ...options,
      cwd: stage,
      timeout: 180_000,
    })

    assert.ifError(result.error)
    assert.equal(result.status, 130, result.stderr || 'Convex local backend setup failed.')

    const { backendVersion } = Schema.decodeSync(
      Schema.fromJsonString(Schema.Struct({ backendVersion: Schema.String })),
    )(fs.readFileSync(path.join(stage, '.convex/local/default/config.json'), 'utf-8'))

    fs.writeFileSync(versionFile, backendVersion)

    if (!fs.existsSync(state)) {
      fs.writeFileSync(path.join(stage, 'convex.json'), json({ functions: '../../convex' }))
      fs.renameSync(stage, state)
    }
  } finally {
    downloadLock.close()
  }
}

const prepare = async () => {
  if (!fs.existsSync(state)) {
    if (!fs.existsSync(cache)) {
      // The optional setup command can repoint this symlink to a shared download cache.
      const downloads = path.join(setup, 'convex-cache')
      fs.mkdirSync(downloads, { recursive: true })
      fs.mkdirSync(path.dirname(cache), { recursive: true })
      fs.symlinkSync(downloads, cache, 'dir')
    }

    const stage = fs.mkdtempSync(path.join(setup, 'prepare.'))

    try {
      for (const name of ['package.json', 'node_modules']) {
        fs.symlinkSync(path.join(root, name), path.join(stage, name))
      }

      await initialize(stage)
    } finally {
      fs.rmSync(stage, { recursive: true, force: true })
    }
  }

  // --env-file makes CLI operations ignore .env and .env.local for target and auth selection.
  fs.writeFileSync(selectionFile, 'CONVEX_DEPLOYMENT=anonymous:anonymous-agent\n')
}

const configure = (origin: string) => {
  const marker = path.resolve(state, 'configured')

  const settings = [
    `SITE_URL=${origin}`,
    `TRUSTED_ORIGINS=${origin}`,
    'EMAIL_FROM=',
    'CLOUDFLARE_ACCOUNT_ID=',
    'CLOUDFLARE_API_TOKEN=',
    'POSTHOG_PROJECT_TOKEN=',
  ]

  if (!fs.existsSync(marker)) {
    settings.push(`BETTER_AUTH_SECRET=${randomBytes(32).toString('hex')}`)
  }

  run(['env', 'set', '--force'], `${Arr.join(settings, '\n')}\n`)
  fs.writeFileSync(marker, '')
}

const start = async () => {
  const port = await freePort()
  const origin = `http://${hostname}.localhost:${port}`
  configure(origin)
  const log = fs.openSync(path.resolve(state, 'dev.log'), 'w')

  // Convex writes both selected public URLs before invoking its --start command.
  const vite =
    'cd "$AFFECT_ROOT/apps/web" && exec node --env-file="$AFFECT_LOCAL_DOTENV" "$AFFECT_ROOT/node_modules/vite/bin/vite.js"'

  const version = fs.readFileSync(versionFile, 'utf-8')
  const args = [cli, ...dev, ...selection, '--local-backend-version', version, '--start', vite]

  const frontend = {
    AFFECT_ROOT: root,
    AFFECT_LOCAL: '1',
    AFFECT_LOCAL_DOTENV: localDotenv,
    PORT: String(port),
    SITE_URL: origin,
    VITE_SITE_URL: origin,
    TRUSTED_ORIGINS: origin,
  }

  const child = spawn(process.execPath, args, {
    cwd: state,
    env: { ...env, ...frontend },
    detached: true,
    stdio: ['ignore', log, log],
  })

  fs.closeSync(log)

  if (action === 'dev') {
    const exited = once(child, 'exit')
    foregroundExit = Promise.race([exited, once(shutdown.signal, 'abort')])
  } else {
    child.unref()
  }

  assert.ok(child.pid !== undefined, 'Failed to start Convex.')

  const data = { pid: child.pid, origin }
  fs.writeFileSync(runtime, json(data))

  for (let i = 0; i < 600 && child.exitCode === null && child.signalCode === null; i += 1) {
    const probe = spawnSync(
      'curl',
      ['-fsS', '--max-time', '2', '--noproxy', '*', `http://127.0.0.1:${port}`],
      { stdio: 'ignore' },
    )

    if (shutdown.signal.aborted || probe.status === 0) {
      return data
    }

    await sleep(250)
  }

  await stop(child.pid)
  throw new Error(`Local startup failed. See ${state}/dev.log`)
}

const saved = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Int, origin: Schema.String })),
)

let data = fs.existsSync(runtime) ? saved(fs.readFileSync(runtime, 'utf-8')) : undefined

if (action === 'setup') {
  assert.ok(argument !== undefined, 'Setup requires a staging directory.')
  await initialize(argument)
} else if (action === 'stop-owned') {
  if (data?.pid === Number(argument)) {
    await stop(data?.pid)
  }
} else if (action === 'stop' || action === 'reset') {
  await stop(data?.pid)

  if (action === 'reset') {
    // A fresh anonymous identity requires an online keygen lookup. Keep its CLI config.
    if (fs.existsSync(deployment)) {
      for (const name of fs.readdirSync(deployment)) {
        if (name !== 'config.json') {
          fs.rmSync(path.join(deployment, name), { recursive: true })
        }
      }
    }

    for (const name of ['configured', 'dev.log']) {
      fs.rmSync(path.join(state, name), { force: true })
    }
  }
} else if (action === 'seed' && (data === undefined || !running(data.pid))) {
  await stop(data?.pid)
  await prepare()
  configure(`http://${hostname}.localhost`)
  run([...seed, '--push', '--codegen', 'disable', '--typecheck', 'disable'])
} else {
  if (action === 'dev' && data !== undefined && running(data.pid)) {
    throw new Error('Local Convex is already running. Stop it with bun run local:stop first.')
  }

  if (data === undefined || !running(data.pid)) {
    assert.ok(action === 'start' || action === 'dev', 'Run local:start first.')

    await stop(data?.pid)
    await prepare()
    data = await start()
  } else {
    await prepare()
  }

  if (action === 'seed' || argument === '--seed') {
    run(seed)
  }

  if ((action === 'start' || action === 'dev') && !shutdown.signal.aborted) {
    process.stdout.write(`URL=${data.origin}\n`)
  }

  if (action === 'count') {
    process.stdout.write(`${run(['run', 'seed:count'])}\n`)
  }

  if (action === 'code') {
    const cloudUrl = Schema.decodeSync(Schema.fromJsonString(Schema.String))(
      run(['run', '--inline-query', 'process.env.CONVEX_CLOUD_URL']),
    )

    const reply = run([
      'run',
      'developmentEmail:send',
      json({ origin: data.origin, cloudUrl, email: 'demo@example.test' }),
    ])

    const { code } = Schema.decodeSync(
      Schema.fromJsonString(Schema.Struct({ email: Schema.Struct({ code: Schema.String }) })),
    )(reply).email

    process.stdout.write(`${code}\n`)
  }
}

lock.close()

if (action === 'dev' && data !== undefined) {
  if (!shutdown.signal.aborted) {
    await foregroundExit
  }

  const result = spawnSync(
    process.execPath,
    [import.meta.filename, 'stop-owned', String(data.pid)],
    { stdio: 'inherit' },
  )

  process.exitCode = result.status ?? 1
}
