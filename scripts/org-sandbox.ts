// This trusted entry point also runs from the app cwd. Only import Node builtins.
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { argv, env, stderr, stdout } from 'node:process'
import { stripVTControlCharacters } from 'node:util'
import { pathToFileURL } from 'node:url'

const megabyte = 1024 * 1024
const safePath = '/usr/local/bin:/usr/bin:/bin'
const image = 'affect-org-sandbox:local'
const keyFormat = /^(?<type>prod|preview):(?<name>[a-z0-9]+(?:-[a-z0-9]+)*)\|[A-Za-z0-9._~+/=-]+$/u

const cloudUrl =
  /^https:\/\/(?<name>[a-z0-9]+(?:-[a-z0-9]+)*)(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)?\.convex\.cloud$/u

const publicOrigins = ['VITE_SITE_URL', 'VITE_CONVEX_URL', 'VITE_CONVEX_SITE_URL'] as const

const validOrigin = (value: string | undefined): value is string =>
  value !== undefined &&
  value.startsWith('https://') &&
  URL.canParse(value) &&
  new URL(value).origin === value

export const workerEnvironment = (settings: NodeJS.ProcessEnv) => {
  const result: Record<string, string> = {}

  for (const name of publicOrigins) {
    const value = settings[name]

    if (!validOrigin(value)) {
      throw new Error(`Expected an HTTPS origin for ${name}.`)
    }

    result[name] = value
  }

  const host = settings['VITE_POSTHOG_HOST']
  const key = settings['VITE_POSTHOG_KEY']

  if (host !== undefined || key !== undefined) {
    if (!validOrigin(host) || key === undefined || key.trim() === '') {
      throw new Error('Set both public PostHog settings or omit both.')
    }

    result['VITE_POSTHOG_HOST'] = host
    result['VITE_POSTHOG_KEY'] = key
  }

  return result
}

export const backendEnvironment = async (settings: NodeJS.ProcessEnv, request = fetch) => {
  const key = settings['CONVEX_DEPLOY_KEY']
  const stage = settings['ALCHEMY_STAGE'] ?? ''
  const target = keyFormat.exec(key ?? '')?.groups

  if (
    target === undefined ||
    key === undefined ||
    !(stage === 'prod' || /^pr-[1-9][0-9]{0,8}$/u.test(stage)) ||
    target['type'] !== (stage === 'prod' ? 'prod' : 'preview')
  ) {
    throw new Error('The provider must supply a key for the concrete stage deployment.')
  }

  // This is the same URL lookup as Convex CLI 1.49.0's existing-deployment selector.
  // Check its response before handing the key to an application-controlled process.
  const response = await request('https://api.convex.dev/api/deployment/url_for_key', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      'Convex-Client': 'npm-cli-1.49.0',
    },
    body: JSON.stringify({ deployKey: key }),
  })

  const url: unknown = response.ok ? await response.json() : undefined

  if (typeof url !== 'string' || cloudUrl.exec(url)?.groups?.['name'] !== target['name']) {
    throw new Error('Convex did not confirm the managed URL for the deployment key.')
  }

  return { CONVEX_SELF_HOSTED_URL: url, CONVEX_SELF_HOSTED_ADMIN_KEY: key }
}

type Mode = 'backend' | 'worker'

const bootstrap = [
  'set -eu',
  'umask 077',
  'mkdir /work/app /tmp/home',
  'cd /work/app',
  'tar -xf -',
  'bun install --frozen-lockfile --no-env-file >/dev/null 2>&1',
]

const commands = {
  backend: [
    'printf "CONVEX_SELF_HOSTED_URL=%s\\nCONVEX_SELF_HOSTED_ADMIN_KEY=%s\\n" "$CONVEX_SELF_HOSTED_URL" "$CONVEX_SELF_HOSTED_ADMIN_KEY" >/tmp/deploy.env',
    'exec node /opt/convex/node_modules/convex/bin/main.js deploy --env-file /tmp/deploy.env --skip-workos-check --typecheck disable --codegen disable',
  ],
  worker: [
    'cp /opt/build-worker-artifact.ts .affect-build-worker-artifact.ts',
    'exec bun --no-env-file .affect-build-worker-artifact.ts 3>&1 >/dev/null',
  ],
}

export const containerArguments = (name: string, mode: Mode, settings: Record<string, string>) => [
  'run',
  '--name',
  name,
  '--pull=never',
  '--rm',
  '--interactive',
  '--read-only',
  '--user',
  '1000:1000',
  '--cap-drop=ALL',
  '--security-opt=no-new-privileges',
  '--network=affect-org-build',
  '--dns=1.1.1.1',
  '--sysctl',
  'net.ipv6.conf.all.disable_ipv6=1',
  '--pids-limit=512',
  '--cpus=2',
  '--memory=5g',
  '--memory-swap=5g',
  '--ulimit',
  'nofile=8192:8192',
  '--log-driver=none',
  '--tmpfs',
  '/work:rw,nosuid,nodev,exec,size=4g,uid=1000,gid=1000,mode=700',
  '--tmpfs',
  '/tmp:rw,nosuid,nodev,exec,size=2g,mode=1777',
  '--env',
  'HOME=/tmp/home',
  '--env',
  'CI=true',
  ...Object.keys(settings).flatMap((key) => ['--env', key]),
  image,
  '/bin/sh',
  '-c',
  [...bootstrap, ...commands[mode]].join('\n'),
]

const validSegment = (part: string) =>
  /^[a-zA-Z0-9_@+-][a-zA-Z0-9_@.+-]{0,199}$/u.test(part) ||
  part === '.well-known' ||
  part === '.assetsignore'

const readFileRecord = (record: Buffer) => {
  const separator = record.indexOf(9)

  if (separator < 1 || separator > 512) {
    throw new Error('Invalid Worker file record.')
  }

  const filename = record.toString('utf-8', 0, separator)
  const encoded = record.toString('utf-8', separator + 1)
  const [root, ...segments] = filename.split('/')

  if (
    (root !== 'modules' && root !== 'assets') ||
    segments.length === 0 ||
    !segments.every(validSegment)
  ) {
    throw new Error('Invalid Worker file path.')
  }

  const bytes = Buffer.from(encoded, 'base64')

  if (bytes.toString('base64') !== encoded) {
    throw new Error('Invalid Worker file bytes.')
  }

  return { filename, bytes }
}

// The container has no writable host mounts. Materialize only regular files in a
// newly created private directory. A wire record cannot express links or devices.
export const materializeArtifact = (destination: string, data: Buffer) => {
  const parent = path.dirname(destination)
  const stat = lstatSync(parent)

  if (
    !path.isAbsolute(destination) ||
    !stat.isDirectory() ||
    stat.mode % 0o100 !== 0 ||
    existsSync(destination)
  ) {
    throw new Error('Worker output requires a fresh directory under private controller scratch.')
  }

  if (data.length > 80 * megabyte) {
    throw new Error('Worker artifact exceeds its size limit.')
  }

  const directory = mkdtempSync(path.join(parent, 'collect-'))

  try {
    mkdirSync(path.join(directory, 'assets'))
    let size = 0
    let main = false

    let offset = 0
    let count = 0

    while (offset < data.length) {
      const end = data.indexOf(10, offset)
      count += 1

      if (end === -1 || count > 20_000) {
        throw new Error('Invalid Worker artifact framing.')
      }

      const { filename, bytes } = readFileRecord(data.subarray(offset, end))
      offset = end + 1
      size += bytes.length

      if (size > 56 * megabyte) {
        throw new Error('Worker artifact exceeds its size limit.')
      }

      const output = path.join(directory, filename)
      mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 })
      writeFileSync(output, bytes, { mode: 0o600, flag: 'wx' })
      main ||= filename === 'modules/server-worker.js' && bytes.length > 0
    }

    if (!main) {
      throw new Error('Worker artifact is missing its server entry.')
    }

    renameSync(directory, destination)
  } finally {
    rmSync(directory, { force: true, recursive: true })
  }
}

export const confirmedDeployLine = (output: string, url: string) => {
  const line = stripVTControlCharacters(output)
    .split(/[\r\n]/u)
    .find((value) => value.trim().replace(/^✔\s*/u, '') === `Deployed Convex functions to ${url}`)

  if (line === undefined) {
    throw new Error('The CLI did not confirm the expected deployment.')
  }

  return `Deployed Convex functions to ${url}\n`
}

const sandboxInput = () => {
  const [mode, extra] = argv.slice(2)
  const source = env['AFFECT_APP_SOURCE']
  const revision = env['AFFECT_APP_REVISION']
  const destination = env['AFFECT_ARTIFACT_DIR']

  if (
    (mode !== 'backend' && mode !== 'worker') ||
    extra !== undefined ||
    source === undefined ||
    !path.isAbsolute(source) ||
    revision === undefined ||
    !/^[a-f0-9]{40}$/u.test(revision)
  ) {
    throw new Error('Invalid organization sandbox input.')
  }

  if (mode === 'worker') {
    if (destination === undefined || !path.isAbsolute(destination)) {
      throw new Error('Provide an absolute Worker destination.')
    }

    const relative = path.relative(realpathSync(source), realpathSync(path.dirname(destination)))

    if (relative !== '..' && !relative.startsWith(`..${path.sep}`)) {
      throw new Error('Worker output must live outside the application checkout.')
    }
  }

  return { mode, source, revision, destination } as const
}

const run = async () => {
  const { mode, source, revision, destination } = sandboxInput()
  const scratch = mkdtempSync(path.join(tmpdir(), 'affect-docker-'))

  const runnerEnv = {
    PATH: safePath,
    HOME: scratch,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }

  const name = path.basename(scratch).toLowerCase()
  const docker = ['--config', scratch, '--host', 'unix:///var/run/docker.sock']

  try {
    const archive = spawnSync('git', ['-C', source, 'archive', '--format=tar', revision], {
      env: runnerEnv,
      cwd: scratch,
      timeout: 60_000,
      maxBuffer: 128 * megabyte,
    })

    if (archive.status !== 0 || archive.error !== undefined) {
      throw new Error('Could not export the immutable application tree.')
    }

    const backend = mode === 'backend' ? await backendEnvironment(env) : undefined
    const settings = backend ?? workerEnvironment(env)

    const result = spawnSync('docker', [...docker, ...containerArguments(name, mode, settings)], {
      cwd: scratch,
      env: { ...runnerEnv, ...settings },
      input: archive.stdout,
      timeout: 12 * 60_000,
      killSignal: 'SIGKILL',
      maxBuffer: (mode === 'worker' ? 80 : 4) * megabyte,
    })

    if (result.status !== 0 || result.error !== undefined) {
      throw new Error('Isolated application command failed.')
    }

    if (backend !== undefined) {
      stdout.write(
        confirmedDeployLine(result.stderr.toString('utf-8'), backend.CONVEX_SELF_HOSTED_URL),
      )
    } else if (destination !== undefined) {
      materializeArtifact(destination, result.stdout)
    }
  } finally {
    // A timed-out Docker client can leave its container running.
    spawnSync('docker', [...docker, 'rm', '-f', name], {
      cwd: scratch,
      env: runnerEnv,
      stdio: 'ignore',
      timeout: 30_000,
    })
    rmSync(scratch, { force: true, recursive: true })
  }
}

if (argv[1] !== undefined && pathToFileURL(path.resolve(argv[1])).href === import.meta.url) {
  await run().catch(() => {
    stderr.write('The isolated application build or deployment failed.\n')
    process.exitCode = 1
  })
}
