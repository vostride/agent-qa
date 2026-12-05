// `agent-qa dashboard` over a version 2 runs database, in a project folder of the test's own.

import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { generateRunId } from '@vostride/agent-qa-ids'

const { mockStartServer } = vi.hoisted(() => ({ mockStartServer: vi.fn() }))

vi.mock('@vostride/agent-qa-dashboard', async () => {
  const actual = await vi.importActual<typeof import('@vostride/agent-qa-dashboard')>(
    '@vostride/agent-qa-dashboard',
  )
  return { ...actual, startServer: mockStartServer }
})

import { defaultCliFailureDeps, runCli } from '../cli-error-handler.js'
import { createDashboardCommand } from '../commands/dashboard.js'

const STORED_RUN = fileURLToPath(new URL('../../../../test-fixtures/retried-test-run/', import.meta.url))

const scratch: string[] = []
let exitCodeBefore: typeof process.exitCode

beforeEach(() => {
  const authDir = mkdtempSync(join(tmpdir(), 'agent-qa-dashboard-upgrade-auth-'))
  scratch.push(authDir)
  vi.stubEnv('XDG_DATA_HOME', authDir)
  exitCodeBefore = process.exitCode
  mockStartServer.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  process.exitCode = exitCodeBefore
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex')

interface Project {
  readonly configPath: string
  readonly dbPath: string
}

// The stored file is checked against its manifest, then copied, because opening it upgrades it.
function projectWithStoredVersion2(): Project {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-qa-dashboard-upgrade-')))
  scratch.push(dir)
  const configPath = join(dir, 'agent-qa.config.yaml')
  writeFileSync(
    configPath,
    `${JSON.stringify({
      workspace: {
        testMatch: ['tests/**/*.test.yaml'],
        suiteMatch: ['suites/**/*.suite.yaml'],
        hooksFile: 'hooks.yaml',
        envFile: '.env',
        secretsFile: '.env.secrets.local',
      },
      services: { mcp: { enabled: false } },
    })}\n`,
  )
  writeFileSync(join(dir, 'hooks.yaml'), 'hooks: []\n')
  writeFileSync(join(dir, '.env'), '')
  writeFileSync(join(dir, '.env.secrets.local'), '')
  const manifest = JSON.parse(readFileSync(join(STORED_RUN, 'MANIFEST.json'), 'utf8')) as {
    files: Array<{ path: string; sha256: string }>
  }
  expect(sha256(join(STORED_RUN, 'runs.db'))).toBe(manifest.files.find((file) => file.path === 'runs.db')?.sha256)
  const dbPath = join(dir, '.agent-qa', 'runs.db')
  mkdirSync(join(dir, '.agent-qa'), { recursive: true })
  copyFileSync(join(STORED_RUN, 'runs.db'), dbPath)
  return { configPath, dbPath }
}

function userVersion(dbPath: string): number {
  const raw = new DatabaseSync(dbPath)
  try {
    return (raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  } finally {
    raw.close()
  }
}

interface DashboardRun {
  readonly stdout: readonly string[]
  readonly stderr: readonly string[]
  readonly exits: readonly number[]
  // The SIGINT handler the started command left, which shuts it down.
  readonly stop?: () => Promise<void>
}

const plain = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, '')

async function runDashboard(project: Project): Promise<DashboardRun> {
  const stdout: string[] = []
  const stderr: string[] = []
  const exits: number[] = []
  const keep = (into: string[]) => (...parts: unknown[]): void => {
    into.push(...plain(parts.map(String).join(' ')).split('\n'))
  }
  vi.spyOn(console, 'log').mockImplementation(keep(stdout))
  vi.spyOn(console, 'warn').mockImplementation(keep(stderr))
  vi.spyOn(console, 'error').mockImplementation(keep(stderr))
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exits.push(code ?? 0)
  }) as typeof process.exit)
  const signalsBefore = new Set([...process.listeners('SIGINT'), ...process.listeners('SIGTERM')])
  const program = new Command().name('agent-qa').option('--config <path>').exitOverride()
  program.addCommand(createDashboardCommand())
  await runCli(
    program,
    ['node', 'agent-qa', '--config', project.configPath, 'dashboard', '--port', '0', '--db', project.dbPath],
    { ...defaultCliFailureDeps(program), exit: (code) => { exits.push(code) } },
  )
  const added = (signal: 'SIGINT' | 'SIGTERM') =>
    process.listeners(signal).filter((listener) => !signalsBefore.has(listener))
  const sigint = added('SIGINT')[0] as (() => Promise<void>) | undefined
  const remove = (): void => {
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      for (const listener of added(signal)) process.removeListener(signal, listener)
    }
  }
  if (sigint === undefined) remove()
  return {
    stdout,
    stderr,
    exits,
    ...(sigint === undefined ? {} : { stop: async () => { try { await sigint() } finally { remove() } } }),
  }
}

describe('agent-qa dashboard over a version 2 runs database', () => {
  it('dashboard does not start when the database cannot be upgraded, names the file and exits 2', async () => {
    const project = projectWithStoredVersion2()
    // A member row whose run is gone fails the upgrade's foreign key check, a real failure.
    const raw = new DatabaseSync(project.dbPath, { enableForeignKeyConstraints: false })
    raw.prepare('INSERT INTO run_members (run_id, test_index) VALUES (?, 0)').run(generateRunId())
    raw.close()
    const before = sha256(project.dbPath)

    const run = await runDashboard(project)

    expect(run.exits).toEqual([2])
    expect(run.stop, 'the dashboard started').toBeUndefined()
    expect(mockStartServer).not.toHaveBeenCalled()
    expect(run.stderr.join('\n')).toContain(
      `Dashboard error: The dashboard database ${project.dbPath} could not be upgraded to version 3: `
        + 'foreign_key_check found 1 row(s) with a missing parent. The file is unchanged. '
        + 'Fix the cause, such as a full disk, and run the command again.',
    )
    expect(sha256(project.dbPath), 'the version 2 file changed').toBe(before)
    expect(userVersion(project.dbPath)).toBe(2)
  })

  it('dashboard says the database was upgraded once on stderr and starts', async () => {
    const project = projectWithStoredVersion2()
    const served: Array<{ readonly versionAtStart: number }> = []
    mockStartServer.mockImplementation(async (options: { db: { close(): void } }) => {
      served.push({ versionAtStart: userVersion(project.dbPath) })
      return { close: async () => { options.db.close() }, cleanupSessions: async () => {}, port: 0 }
    })

    const run = await runDashboard(project)
    try {
      expect(run.exits, `stderr: ${run.stderr.join(' | ')}`).toEqual([])
      expect(served).toEqual([{ versionAtStart: 3 }])
      const line = `agent-qa upgraded the dashboard database at ${project.dbPath}. An older agent-qa can no longer open it.`
      expect(run.stderr.filter((printed) => printed.includes(line))).toHaveLength(1)
      expect(run.stdout.filter((printed) => printed.includes(line))).toEqual([])
    } finally {
      await run.stop?.()
    }
    expect(run.exits).toEqual([0])
  })
})
