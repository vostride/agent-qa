// An unrecordable run is refused before any effect; a later write failure leaves the verdict alone.

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { invokeFunction } from '@vostride/agent-qa-agent'
import { RunIdAlreadyInUseError } from '@vostride/agent-qa-agent-local'
import { DashboardDatabase } from '@vostride/agent-qa-dashboard'
import { generateRunId } from '@vostride/agent-qa-ids'
import type { RunStartAcknowledgement, RunsStartInput } from '@vostride/agent-qa-schema'
import type { RunEventEnvelope } from '@vostride/agent-qa-schema'

import { CLI_ENTRY, REBUILD_INSTRUCTION, buildFreshness, hermeticEnv } from '../../__tests__/conformance/spawned-chat.js'
import { createRunRecord, doorRunAttributes } from '../../commands/run.js'
import { CLI_FUNCTION_CALLER, composeCliLocalAgent } from '../local-agent-host.js'
import type { ComposeCliLocalAgentInput } from '../local-agent-host.js'
import { composeRunOwnership } from '../run-owner-probe.js'
import {
  CountingTarget,
  createInProcessFixture,
  runDirs,
  removeInProcessFixtures,
} from './in-process-run-fixture.js'
import { pinProcessTmpdir, removeTempRoots } from '../../__tests__/temp-roots.js'
import type { PinnedTmpdir } from '../../__tests__/temp-roots.js'

let pinnedTmpdir: PinnedTmpdir | undefined
beforeAll(() => { pinnedTmpdir = pinProcessTmpdir() })
afterAll(() => {
  pinnedTmpdir?.restore()
  if (pinnedTmpdir !== undefined) removeTempRoots([pinnedTmpdir.root])
})

type Fixture = ReturnType<typeof createInProcessFixture>

const RUN_BUDGET_MS = 180_000
const NOT_STARTED = 'The run was not started.'

const target = new CountingTarget()
const priorBrowsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH
const opened: Array<() => Promise<void> | void> = []

beforeAll(async () => { await target.listen() })
afterAll(async () => {
  await target.close()
  if (priorBrowsersPath === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH
  else process.env.PLAYWRIGHT_BROWSERS_PATH = priorBrowsersPath
  removeInProcessFixtures()
})
afterEach(async () => {
  for (const close of opened.splice(0).reverse()) await close()
  vi.restoreAllMocks()
})

function posixOnly(): void {
  if (process.platform === 'win32') throw new Error('POSIX run lifecycle required; never skip')
}

function fixture(): Fixture {
  const created = createInProcessFixture({ origin: target.origin, environment: 'local' })
  const browsersRoot = join(created.project, 'no-browsers')
  mkdirSync(browsersRoot, { recursive: true })
  process.env.PLAYWRIGHT_BROWSERS_PATH = browsersRoot
  return created
}

function runsDbOf(project: Fixture): string {
  return join(project.project, '.agent-qa', 'runs.db')
}

function declareDbPath(project: Fixture, dbPath: string): void {
  const config = readFileSync(project.configPath, 'utf8')
  writeFileSync(project.configPath, `${config}services:\n  dashboard:\n    dbPath: ${dbPath}\n`)
}

const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex')

const STORED_RUN = fileURLToPath(new URL('../../../../../test-fixtures/retried-test-run/', import.meta.url))

// The stored file is checked against its manifest, then copied, because opening it upgrades it.
function seedStoredVersion2(path: string): void {
  const manifest = JSON.parse(readFileSync(join(STORED_RUN, 'MANIFEST.json'), 'utf8')) as {
    files: Array<{ path: string; sha256: string }>
  }
  expect(sha256(join(STORED_RUN, 'runs.db'))).toBe(manifest.files.find((file) => file.path === 'runs.db')?.sha256)
  mkdirSync(join(path, '..'), { recursive: true })
  copyFileSync(join(STORED_RUN, 'runs.db'), path)
}

// A member row whose run is gone fails the upgrade's foreign key check, a real failure.
function addOrphanMember(path: string): void {
  const raw = new DatabaseSync(path, { enableForeignKeyConstraints: false })
  try {
    raw.prepare('INSERT INTO run_members (run_id, test_index) VALUES (?, 0)').run(generateRunId())
  } finally {
    raw.close()
  }
}

function userVersion(path: string): number {
  const raw = new DatabaseSync(path)
  try {
    return (raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  } finally {
    raw.close()
  }
}

const STORED_RUN_ID = (JSON.parse(readFileSync(join(STORED_RUN, 'MANIFEST.json'), 'utf8')) as {
  pins: { runIds: string[] }
}).pins.runIds[0]!

function spawnFn(project: Fixture, args: readonly string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [CLI_ENTRY, '--config', project.configPath, 'fn', ...args], {
      cwd: project.project,
      env: { ...hermeticEnv(project.project), PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    child.on('close', (code) => done({ code, stdout, stderr }))
  })
}

function upgradeLines(lines: readonly string[], path: string): string[] {
  return lines.flatMap((line) => line.split('\n')).filter((line) => (
    line.includes(`agent-qa upgraded the dashboard database at ${path}. An older agent-qa can no longer open it.`)
  ))
}

async function start(
  project: Fixture,
  request: RunsStartInput,
  runBridge?: ComposeCliLocalAgentInput['runBridge'],
): Promise<{ ack?: RunStartAcknowledgement; error?: unknown }> {
  const composed = composeCliLocalAgent({
    agentQaRoot: project.agentQaRoot,
    configPath: project.configPath,
    ...(runBridge === undefined ? {} : { runBridge }),
  })
  opened.push(() => composed.close())
  try {
    return { ack: await invokeFunction(composed.registry, 'runs.start', request, CLI_FUNCTION_CALLER) as RunStartAcknowledgement }
  } catch (error) {
    return { error }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function rawRow(path: string, runId: string): string {
  const db = new DatabaseSync(path)
  try {
    return JSON.stringify(db.prepare('SELECT * FROM runs WHERE id = ?').all(runId))
  } finally {
    db.close()
  }
}

describe('a run record that cannot open refuses the run', () => {
  it('a version-4 runs.db refuses the run naming the file and leaves it untouched', async () => {
    const project = fixture()
    const path = runsDbOf(project)
    mkdirSync(join(project.project, '.agent-qa'), { recursive: true })
    const old = new DatabaseSync(path)
    old.exec('CREATE TABLE runs (id TEXT PRIMARY KEY); PRAGMA user_version = 4')
    old.close()
    const before = sha256(path)

    const outcome = await start(project, { patterns: [project.testPattern] })

    expect(outcome.ack?.runId, 'the door acknowledged a run').toBeUndefined()
    const message = messageOf(outcome.error)
    expect(message).toContain(path)
    expect(message).toContain('version 4')
    expect(message).toContain(NOT_STARTED)
    expect(runDirs(project).length, 'run directories').toBe(0)
    expect(sha256(path), 'the version-4 file changed').toBe(before)
  }, RUN_BUDGET_MS)

  it('a version 2 runs.db that cannot be upgraded refuses the run naming the file and leaves it untouched', async () => {
    const project = fixture()
    const path = runsDbOf(project)
    seedStoredVersion2(path)
    addOrphanMember(path)
    const before = sha256(path)

    const outcome = await start(project, { patterns: [project.testPattern] })

    expect(outcome.ack?.runId, 'the door acknowledged a run').toBeUndefined()
    expect(messageOf(outcome.error)).toBe(
      `The dashboard database ${path} could not be upgraded to version 3: `
        + 'foreign_key_check found 1 row(s) with a missing parent. The file is unchanged. '
        + `Fix the cause, such as a full disk, and run the command again. ${NOT_STARTED}`,
    )
    expect(runDirs(project).length, 'run directories').toBe(0)
    expect(sha256(path), 'the version 2 file changed').toBe(before)
  }, RUN_BUDGET_MS)

  it('a version 2 runs.db another process keeps upgrading past the wait refuses the run', async () => {
    const project = fixture()
    const path = runsDbOf(project)
    seedStoredVersion2(path)
    // The other process: a write lock held for longer than the wait, whose clock runs fast here.
    const holder = new DatabaseSync(path)
    holder.exec('BEGIN IMMEDIATE')
    opened.push(() => {
      holder.exec('ROLLBACK')
      holder.close()
    })
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => (clock += 61_000))

    const outcome = await start(project, { patterns: [project.testPattern] })

    expect(outcome.ack?.runId, 'the door acknowledged a run').toBeUndefined()
    expect(messageOf(outcome.error)).toBe(
      `Another agent-qa process is upgrading the dashboard database at ${path}. `
        + `Run the command again in a moment. ${NOT_STARTED}`,
    )
    expect(runDirs(project).length, 'run directories').toBe(0)
  }, RUN_BUDGET_MS)

  it('a run that upgraded the dashboard database says so once on stderr and runs; the next run says nothing', async () => {
    const project = fixture()
    const path = runsDbOf(project)
    seedStoredVersion2(path)
    const warned: string[] = []
    const printed: string[] = []
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warned.push(args.map(String).join(' ')) })
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { warned.push(args.map(String).join(' ')) })
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { printed.push(args.map(String).join(' ')) })

    const first = await start(project, { patterns: [project.testPattern] })

    expect(first.ack?.runId, messageOf(first.error)).toBeDefined()
    expect(userVersion(path)).toBe(3)
    expect(upgradeLines(warned, path), `stderr: ${warned.join(' | ')}`).toHaveLength(1)
    expect(upgradeLines(printed, path), 'the upgrade line reached stdout').toEqual([])

    warned.length = 0
    const second = await start(project, { patterns: [project.testPattern] })

    expect(second.ack?.runId, messageOf(second.error)).toBeDefined()
    expect(upgradeLines(warned, path), `stderr: ${warned.join(' | ')}`).toEqual([])
  }, RUN_BUDGET_MS)

  it('an unwritable runs.db folder refuses the run in one plain sentence', async () => {
    posixOnly()
    const project = fixture()
    const locked = join(project.project, 'locked')
    mkdirSync(locked)
    chmodSync(locked, 0o555)
    opened.push(() => chmodSync(locked, 0o755))
    let probeWrote = true
    try {
      writeFileSync(join(locked, 'probe'), '')
    } catch {
      probeWrote = false
    }
    if (probeWrote) throw new Error('the locked folder accepted a write; this cell cannot run as root')
    declareDbPath(project, 'locked/runs.db')

    const outcome = await start(project, { patterns: [project.testPattern] })

    expect(outcome.ack?.runId, 'the door acknowledged a run').toBeUndefined()
    expect(messageOf(outcome.error)).toContain(
      `agent-qa could not open the runs database at ${join(locked, 'runs.db')}, so the run was not started:`,
    )
    expect(runDirs(project).length, 'run directories').toBe(0)
  }, RUN_BUDGET_MS)

  it('a corrupt runs.db refuses the run in one plain sentence', async () => {
    const project = fixture()
    const path = runsDbOf(project)
    mkdirSync(join(project.project, '.agent-qa'), { recursive: true })
    writeFileSync(path, 'this is not a database, it is a sentence long enough to fill a header page\n'.repeat(20))

    const outcome = await start(project, { patterns: [project.testPattern] })

    expect(outcome.ack?.runId, 'the door acknowledged a run').toBeUndefined()
    expect(messageOf(outcome.error)).toContain(
      `agent-qa could not open the runs database at ${path}, so the run was not started:`,
    )
    expect(runDirs(project).length, 'run directories').toBe(0)
  }, RUN_BUDGET_MS)

  it('a run id whose row belongs to another process is refused before any effect', async () => {
    const project = fixture()
    const path = runsDbOf(project)
    const runId = generateRunId()
    const elsewhere = new DashboardDatabase({
      dbPath: path,
      runOwnership: {
        self: { pid: 4343, incarnation: 'proc-starttime:elsewhere', host: 'elsewhere' },
        probe: { isAlive: () => true, incarnationOf: () => undefined },
      },
    })
    elsewhere.insertRun({
      id: runId,
      name: 'owned elsewhere',
      status: 'running',
      duration: 0,
      startedAt: '2026-10-17T00:00:00.000Z',
      endedAt: '2026-10-17T00:00:00.000Z',
      platform: 'web',
    })
    elsewhere.close()
    const before = rawRow(path, runId)

    const outcome = await start(project, {
      runId: runId as RunsStartInput['runId'],
      patterns: [project.testPattern],
    })

    expect(outcome.error, messageOf(outcome.error)).toBeInstanceOf(RunIdAlreadyInUseError)
    expect(rawRow(path, runId) === before, 'the other process row changed').toBe(true)
    expect(runDirs(project).length, 'run directories').toBe(0)
  }, RUN_BUDGET_MS)

  it('fn --json keeps stdout one JSON document when the read upgraded the runs database', async () => {
    posixOnly()
    expect(JSON.stringify(buildFreshness()), REBUILD_INSTRUCTION).toBe('{"missing":[],"stale":[]}')
    const project = fixture()
    const path = runsDbOf(project)
    seedStoredVersion2(path)
    const input = JSON.stringify({ runId: STORED_RUN_ID })

    const first = await spawnFn(project, ['runs.detail', '--input', input, '--json'])

    let parsed: unknown
    try {
      parsed = JSON.parse(first.stdout)
    } catch {
      parsed = undefined
    }
    expect(parsed !== undefined, `stdout is not one JSON document: ${first.stdout.slice(0, 400)} | stderr: ${first.stderr.slice(0, 400)}`).toBe(true)
    expect(JSON.stringify(parsed)).toContain(STORED_RUN_ID)
    expect(userVersion(path)).toBe(3)
    expect(upgradeLines([first.stderr], path), `stderr: ${first.stderr.slice(0, 400)}`).toHaveLength(1)

    const second = await spawnFn(project, ['runs.detail', '--input', input, '--json'])

    expect(() => JSON.parse(second.stdout) as unknown).not.toThrow()
    expect(upgradeLines([second.stderr], path), `stderr: ${second.stderr.slice(0, 400)}`).toEqual([])
  }, RUN_BUDGET_MS)

  it('a read whose runs database cannot be upgraded fails naming the file and leaves it untouched', async () => {
    posixOnly()
    expect(JSON.stringify(buildFreshness()), REBUILD_INSTRUCTION).toBe('{"missing":[],"stale":[]}')
    const project = fixture()
    const path = runsDbOf(project)
    seedStoredVersion2(path)
    addOrphanMember(path)
    const before = sha256(path)

    const read = await spawnFn(project, ['runs.detail', '--input', JSON.stringify({ runId: STORED_RUN_ID }), '--json'])

    expect(read.code, `stdout: ${read.stdout.slice(0, 400)} | stderr: ${read.stderr.slice(0, 400)}`).not.toBe(0)
    expect(`${read.stdout}${read.stderr}`).toContain(
      `The dashboard database ${path} could not be upgraded to version 3: `
        + 'foreign_key_check found 1 row(s) with a missing parent.',
    )
    expect(sha256(path), 'the version 2 file changed').toBe(before)
  }, RUN_BUDGET_MS)

  it('an evidence read whose runs database cannot be upgraded fails naming the file and leaves it untouched', async () => {
    posixOnly()
    expect(JSON.stringify(buildFreshness()), REBUILD_INSTRUCTION).toBe('{"missing":[],"stale":[]}')
    const project = fixture()
    const path = runsDbOf(project)
    seedStoredVersion2(path)
    addOrphanMember(path)
    const before = sha256(path)

    const input = { runId: STORED_RUN_ID, testIndex: 0, stepIndex: 0, kind: 'console' }
    const read = await spawnFn(project, [
      'runs.evidence', '--input', JSON.stringify(input), '--json',
    ])
    const said = `stdout: ${read.stdout.slice(0, 400)} | stderr: ${read.stderr.slice(0, 400)}`

    expect(read.code, said).not.toBe(0)
    expect(`${read.stdout}${read.stderr}`).toContain(
      `The dashboard database ${path} could not be upgraded to version 3: `
        + 'foreign_key_check found 1 row(s) with a missing parent.',
    )
    expect(`${read.stdout}${read.stderr}`).not.toContain('storage-read-failed')
    expect(sha256(path), 'the version 2 file changed').toBe(before)
  }, RUN_BUDGET_MS)

  it('fn --json keeps stdout one JSON document while the run is recorded', async () => {
    posixOnly()
    expect(JSON.stringify(buildFreshness()), REBUILD_INSTRUCTION).toBe('{"missing":[],"stale":[]}')
    const project = fixture()
    const input = JSON.stringify({ patterns: [project.testPattern] })
    const outcome = await new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
      const child = spawn(
        process.execPath,
        [CLI_ENTRY, '--config', project.configPath, 'fn', 'runs.start', '--input', input, '--json'],
        {
          cwd: project.project,
          env: {
            ...hermeticEnv(project.project),
            AGENT_QA_LIVE_EVENTS: 'true',
            PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? '',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      )
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
      child.on('close', (code) => done({ code, stdout, stderr }))
    })

    let parsed: unknown
    try {
      parsed = JSON.parse(outcome.stdout)
    } catch {
      parsed = undefined
    }
    expect(parsed !== undefined, `stdout is not one JSON document: ${outcome.stdout.slice(0, 400)} | stderr: ${outcome.stderr.slice(0, 400)}`).toBe(true)
    const runId = JSON.stringify(parsed).match(/r_[a-z-]+/)?.[0]
    expect(runId, 'the JSON document names no run id').toBeDefined()
    const db = new DashboardDatabase({ dbPath: runsDbOf(project) })
    try {
      expect(db.getRun(runId!)?.id, 'runs.db holds no row for the fn run').toBe(runId)
    } finally {
      db.close()
    }
  }, RUN_BUDGET_MS)
})

describe('a record write that fails after the start', () => {
  it('a write that fails after the start leaves the verdict and says the record is incomplete', async () => {
    const project = fixture()
    const real = new DashboardDatabase({ dbPath: runsDbOf(project), runOwnership: composeRunOwnership() })
    opened.push(() => real.close())
    let thrown = false
    const failing = new Proxy(real, {
      get(subject, property, receiver) {
        const value = Reflect.get(subject, property, receiver) as unknown
        if (property === 'updateRun' && typeof value === 'function') {
          return (...args: unknown[]) => {
            if (!thrown) {
              thrown = true
              throw new Error('disk I/O error')
            }
            return (value as (...rest: unknown[]) => unknown).apply(subject, args)
          }
        }
        return typeof value === 'function' ? (value as (...rest: unknown[]) => unknown).bind(subject) : value
      },
    })
    const warned: string[] = []
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warned.push(args.map(String).join(' ')) })

    const outcome = await start(project, { patterns: [project.testPattern] }, {
      record: { db: failing, queueRun: () => undefined },
    })

    const runId = outcome.ack?.runId
    expect(runId, messageOf(outcome.error)).toBeDefined()
    expect(thrown, 'the failing write was never reached').toBe(true)
    const events = readFileSync(join(project.agentQaRoot, 'runs', runId!, 'events.jsonl'), 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { type: string; payload?: { verdict?: string } })
    const verdict = events.find((event) => event.type === 'verdict')?.payload?.verdict
    expect(verdict, 'the run published no verdict').toBeDefined()
    expect(real.getRun(runId!)?.status).toBe(verdict)
    const incomplete = warned.flatMap((line) => line.split('\n')).filter((line) => line.includes('but its dashboard record is incomplete'))
    expect(incomplete.length, `incomplete-record lines: ${incomplete.join(' | ')}`).toBe(1)
  }, RUN_BUDGET_MS)
})

// A write failing right after the claim, or after a member finished, still closes the row.
describe('a failed write still closes the row with the verdict status', () => {
  function failOn(
    real: DashboardDatabase,
    method: 'insertRunArtifact' | 'updateRun',
    fails: (args: unknown[]) => boolean,
  ): { db: DashboardDatabase; reached: () => boolean } {
    let thrown = false
    const db = new Proxy(real, {
      get(subject, property, receiver) {
        const value = Reflect.get(subject, property, receiver) as unknown
        if (property === method && typeof value === 'function') {
          return (...args: unknown[]) => {
            if (!thrown && fails(args)) {
              thrown = true
              throw new Error('disk I/O error')
            }
            return (value as (...rest: unknown[]) => unknown).apply(subject, args)
          }
        }
        return typeof value === 'function' ? (value as (...rest: unknown[]) => unknown).bind(subject) : value
      },
    })
    return { db, reached: () => thrown }
  }

  function verdictOf(project: Fixture, runId: string): string | undefined {
    return readFileSync(join(project.agentQaRoot, 'runs', runId, 'events.jsonl'), 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { type: string; payload?: { verdict?: string } })
      .find((event) => event.type === 'verdict')?.payload?.verdict
  }

  it('an artifact write that fails right after the claim still closes the row with the verdict status', async () => {
    const project = fixture()
    const real = new DashboardDatabase({ dbPath: runsDbOf(project), runOwnership: composeRunOwnership() })
    opened.push(() => real.close())
    const failing = failOn(real, 'insertRunArtifact', () => true)
    const warned: string[] = []
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warned.push(args.map(String).join(' ')) })

    const outcome = await start(project, { patterns: [project.testPattern] }, {
      record: { db: failing.db, queueRun: () => undefined },
    })

    const runId = outcome.ack?.runId
    expect(runId, messageOf(outcome.error)).toBeDefined()
    expect(failing.reached(), 'the failing write was never reached').toBe(true)
    const verdict = verdictOf(project, runId!)
    expect(verdict, 'the run published no verdict').toBeDefined()
    expect(real.getRun(runId!)?.status).toBe(verdict)
    expect(real.readRunOwner(runId!)?.pid, 'the row is not owned by this process').toBe(process.pid)
    const incomplete = warned.flatMap((line) => line.split('\n')).filter((line) => line.includes('but its dashboard record is incomplete'))
    expect(incomplete.length, `incomplete-record lines: ${incomplete.join(' | ')}`).toBe(1)
  }, RUN_BUDGET_MS)

  it("a two-member run whose second member's write fails ends at the run's verdict status", async () => {
    const configDir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-qa-record-close-')))
    opened.push(() => rmSync(configDir, { recursive: true, force: true }))
    mkdirSync(join(configDir, '.agent-qa'), { recursive: true })
    const real = new DashboardDatabase({
      dbPath: join(configDir, '.agent-qa', 'runs.db'),
      runOwnership: composeRunOwnership(),
    })
    opened.push(() => real.close())
    // A member's write is its duration, never a status.
    let memberWrites = 0
    const failing = failOn(real, 'updateRun', ([, updates]) => (
      (updates as { duration?: unknown } | undefined)?.duration !== undefined && ++memberWrites === 2
    ))
    const warned: string[] = []
    const record = createRunRecord({
      attributes: doorRunAttributes('cli'),
      host: { db: failing.db, queueRun: () => undefined },
      warn: (line) => { warned.push(line) },
    })
    opened.push(() => record.close())
    const runId = generateRunId()
    await record.open({ runId, configDir })
    expect(record.db, 'the record did not use the lent handle').toBe(failing.db)
    const subscriber = record.subscriber({
      mask: (text) => text,
      members: [
        { testId: 't-a', name: 'Member A', filePath: 'tests/a.yaml' },
        { testId: 't-b', name: 'Member B', filePath: 'tests/b.yaml' },
      ],
    })
    let seq = 0
    const send = (type: RunEventEnvelope['type'], payload: Record<string, unknown>): void => {
      seq += 1
      subscriber.handler({ seq, ts: seq, runId, type, payload } as RunEventEnvelope)
    }

    send('runStarted', { memberTestCount: 2 })
    send('testStarted', { testId: 't-a', testIndex: 0, name: 'Member A', filePath: 'tests/a.yaml' })
    send('testFinished', { testId: 't-a', testIndex: 0, outcome: 'passed', durationMs: 10 })
    expect(real.getRun(runId)?.duration, "the first member's write did not land").toBe(10)
    expect(real.getRun(runId)?.status, 'a member moved the row off running').toBe('running')
    send('testStarted', { testId: 't-b', testIndex: 1, name: 'Member B', filePath: 'tests/b.yaml' })
    send('testFinished', { testId: 't-b', testIndex: 1, outcome: 'failed', durationMs: 10 })
    send('verdict', { verdict: 'failed' })
    send('runFinished', { aggregateVerdict: 'failed', disposition: 'detached', finalSeq: seq + 1 })
    await subscriber.flush()

    expect(failing.reached(), 'the failing write was never reached').toBe(true)
    expect(real.getRun(runId)?.status).toBe('failed')
    expect(real.readRunOwner(runId)?.pid, 'the row is not owned by this process').toBe(process.pid)
    const incomplete = warned.flatMap((line) => line.split('\n'))
      .filter((line) => line.includes('The run finished (failed), but its dashboard record is incomplete'))
    expect(incomplete.length, `incomplete-record lines: ${warned.join(' | ')}`).toBe(1)
  }, RUN_BUDGET_MS)
})
