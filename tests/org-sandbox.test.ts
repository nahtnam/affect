import { Array, Schema, String } from 'effect'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { execPath } from 'node:process'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  backendEnvironment,
  confirmedDeployLine,
  containerArguments,
  materializeArtifact,
  workerEnvironment,
} from '../scripts/org-sandbox'

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const publicSettings = {
  VITE_SITE_URL: 'https://example.test',
  VITE_CONVEX_URL: 'https://calm-hare-123.eu-west-1.convex.cloud',
  VITE_CONVEX_SITE_URL: 'https://calm-hare-123.eu-west-1.convex.site',
}

const privateSettings = {
  CONVEX_ACCESS_TOKEN: 'team-secret',
  CLOUDFLARE_API_TOKEN: 'organization-secret',
  GH_TOKEN: 'github-secret',
  ACTIONS_RUNTIME_TOKEN: 'runtime-secret',
  DOCKER_HOST: 'remote-daemon',
  NODE_OPTIONS: '--require=/tmp/project',
  VITE_UNREVIEWED: 'sensitive',
}

const adminKey = 'preview:calm-hare-123|fixture-only'
const backend = { CONVEX_DEPLOY_KEY: adminKey, ALCHEMY_STAGE: 'pr-42' }
const cloudUrl = publicSettings.VITE_CONVEX_URL
const temporary: string[] = []

const scratch = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'affect-test-'))
  temporary.push(dir)

  return dir
}

describe('organization sandbox', () => {
  it('gives the frontend only its public settings on a bounded credential-free container', () => {
    const settings = workerEnvironment({ ...publicSettings, ...privateSettings, ...backend })
    expect(settings).toStrictEqual(publicSettings)
    const args = containerArguments('fixture', 'worker', settings)
    expect(args).toStrictEqual(
      expect.arrayContaining([
        '--network=affect-org-build',
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--memory=5g',
        '--pids-limit=512',
      ]),
    )
    expect(Array.join(args, ' ')).not.toMatch(
      /--volume|--mount|docker\.sock|CONVEX_SELF_HOSTED_ADMIN_KEY|GH_TOKEN|ACTIONS_RUNTIME|--privileged/u,
    )
    expect(args).not.toContain(publicSettings.VITE_SITE_URL)
  })

  it('requires a valid public origin and a complete optional PostHog pair', () => {
    expect(() =>
      workerEnvironment({ ...publicSettings, VITE_SITE_URL: 'https://user:pass@example.test' }),
    ).toThrow(Error)
    expect(() => workerEnvironment({ ...publicSettings, VITE_POSTHOG_KEY: 'public' })).toThrow(
      Error,
    )

    const posthog = {
      VITE_POSTHOG_HOST: 'https://analytics.example.test',
      VITE_POSTHOG_KEY: 'public',
    }

    expect(workerEnvironment({ ...publicSettings, ...posthog })).toStrictEqual({
      ...publicSettings,
      ...posthog,
    })
  })

  it('pins the backend env file to the named deployment including regional URLs', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json(cloudUrl))
    const settings = await backendEnvironment({ ...backend, ...privateSettings }, request)
    expect(request).toHaveBeenCalledWith(
      'https://api.convex.dev/api/deployment/url_for_key',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        body: encode({ deployKey: adminKey }),
      }),
    )
    expect(settings).toStrictEqual({
      CONVEX_SELF_HOSTED_URL: cloudUrl,
      CONVEX_SELF_HOSTED_ADMIN_KEY: adminKey,
    })
    const args = containerArguments('fixture', 'backend', settings)
    expect(Array.join(args, ' ')).toContain(
      '/opt/convex/node_modules/convex/bin/main.js deploy --env-file /tmp/deploy.env',
    )
    expect(Array.join(args, ' ')).not.toContain(adminKey)
  })

  it.each([
    'preview:team:project|secret',
    'project:team:proj|secret',
    'dev:calm-hare-123|secret',
    'prod:calm-hare-123|secret',
    'opaque-token',
  ])('rejects an unsuitable key before remote lookup', async (key) => {
    const request = vi.fn<typeof fetch>()
    await expect(
      backendEnvironment({ ...backend, CONVEX_DEPLOY_KEY: key }, request),
    ).rejects.toThrow(Error)
    expect(request).not.toHaveBeenCalled()
  })

  it.each([
    'https://wrong.convex.cloud',
    'https://calm-hare-123.example.test',
    'https://calm-hare-123.convex.cloud/other',
  ])('rejects a mismatched lookup result', async (url) => {
    await expect(
      backendEnvironment(backend, vi.fn<typeof fetch>().mockResolvedValue(Response.json(url))),
    ).rejects.toThrow(Error)
  })

  it('emits only an exact CLI success line for the expected deployment', () => {
    const line = `Deployed Convex functions to ${cloudUrl}`
    expect(confirmedDeployLine(`untrusted-output\n✔ ${line}\n`, cloudUrl)).toBe(`${line}\n`)
    expect(() =>
      confirmedDeployLine('✔ Deployed Convex functions to https://other.convex.cloud', cloudUrl),
    ).toThrow(Error)
    expect(() =>
      confirmedDeployLine(`Would have deployed Convex functions to ${cloudUrl}`, cloudUrl),
    ).toThrow(Error)
  })
})

const content = Buffer.from('sample').toString('base64')
const entry = ['modules/server-worker.js', content]

type TestRecord = string[] | { name: string; type: string; target?: string }

const packet = (files: readonly TestRecord[]) => {
  const records = Array.map((file: TestRecord) =>
    Array.isArray(file) ? `${Array.join(file, '\t')}\n` : `${encode(file)}\n`,
  )(files)

  return Buffer.from(Array.join(records, ''))
}

describe('Worker artifact exchange', () => {
  afterEach(() => {
    for (const dir of temporary.splice(0)) {
      rmSync(dir, { force: true, recursive: true })
    }
  })

  it('runs the native wrapper with a real revision archive and a simulated Docker daemon', () => {
    const dir = scratch()
    const output = path.join(dir, 'worker')
    const source = fileURLToPath(new URL('../', import.meta.url))
    const entrypoint = path.join(source, 'scripts/org-sandbox.ts')
    const loader = path.join(dir, 'docker-fixture.mjs')
    const revision = spawnSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf-8' })
    expect(revision.status).toBe(0)

    // This executable fixture intercepts every Docker call, including cleanup.
    // Keep the real Node entry point, git archive, child arguments and artifact reader.
    writeFileSync(
      loader,
      `
      import cp from 'node:child_process'
      import { syncBuiltinESMExports } from 'node:module'
      import assert from 'node:assert/strict'
      const original = cp.spawnSync
      cp.spawnSync = (command, args, options) => {
        if (command === 'git') return original(command, args, options)
        assert.equal(command, 'docker')
        if (args.includes('rm')) return {status: 0}
        assert.ok(args.includes('run') && args.includes('--network=affect-org-build'))
        assert.ok(options.input.includes(Buffer.from('ustar')))
        assert.deepEqual(Object.keys(options.env).sort(), [
          'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'HOME', 'PATH',
          'VITE_CONVEX_SITE_URL', 'VITE_CONVEX_URL', 'VITE_SITE_URL',
        ])
        return { status: 0, stdout: Buffer.from('modules/server-worker.js\\tc2FtcGxl\\n'), stderr: Buffer.alloc(0) }
      }
      syncBuiltinESMExports()
    `,
    )

    const result = spawnSync(execPath, ['--import', loader, entrypoint, 'worker'], {
      cwd: dir,
      env: {
        ...privateSettings,
        ...publicSettings,
        NODE_OPTIONS: '',
        AFFECT_APP_SOURCE: source,
        AFFECT_APP_REVISION: String.trim(revision.stdout),
        AFFECT_ARTIFACT_DIR: output,
      },
      stdio: 'pipe',
    })

    expect(result.status).toBe(0)
    expect(readFileSync(path.join(output, 'modules/server-worker.js'), 'utf-8')).toBe('sample')
  })

  it('writes inert regular module and asset bytes into a new directory', () => {
    const output = path.join(scratch(), 'worker')
    materializeArtifact(
      output,
      packet([
        entry,
        ['modules/assets/chunk.js', content],
        ['assets/.well-known/app.txt', content],
      ]),
    )
    const file = path.join(output, 'modules/server-worker.js')
    expect(readFileSync(file, 'utf-8')).toBe('sample')
    expect(lstatSync(file).nlink).toBe(1)
    expect(lstatSync(file).isFile()).toBeTruthy()
    expect(readFileSync(path.join(output, 'assets/.well-known/app.txt'), 'utf-8')).toBe('sample')
    expect(() => {
      materializeArtifact(output, packet([entry]))
    }).toThrow(Error)
  })

  it.each([
    ['traversal', [entry, ['assets/../../outside', content]]],
    ['absolute path', [entry, ['/outside', content]]],
    ['duplicate', [entry, entry]],
    ['bad bytes', [entry, ['assets/file', ';;']]],
    ['symlink', [entry, { name: 'assets/link', type: 'symlink', target: '/outside' }]],
    ['hardlink', [entry, { name: 'assets/link', type: 'hardlink', target: '/outside' }]],
    ['device', [entry, { name: 'assets/link', type: 'device' }]],
    ['missing entry', [['assets/file', content]]],
  ])('rejects %s without exposing partial output', (_label, files) => {
    const output = path.join(scratch(), 'worker')
    expect(() => {
      materializeArtifact(output, packet(files))
    }).toThrow(Error)
    expect(existsSync(output)).toBeFalsy()
  })

  it('rejects a symlinked host output parent', () => {
    const dir = scratch()
    const link = path.join(dir, 'link')
    symlinkSync(dir, link)
    expect(() => {
      materializeArtifact(path.join(link, 'worker'), packet([entry]))
    }).toThrow(Error)
  })
})
