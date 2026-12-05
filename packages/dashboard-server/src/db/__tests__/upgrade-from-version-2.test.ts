// Each cell copies a stored file to a temporary folder first, because opening a file upgrades it.

import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { DashboardDatabase, RunsDatabaseUpgradeFailedError } from '../database.js'
import { UPGRADE_FROM_VERSION_2 } from '../schema.js'
import { createDashboardSqliteDatabase, type DashboardSqliteDatabase } from '../sqlite.js'

const fault = vi.hoisted(() => ({ failOn: undefined as string | undefined, executed: [] as string[] }))

vi.mock('../sqlite.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../sqlite.js')>()
  return {
    ...original,
    createDashboardSqliteDatabase: (path: string) => {
      const real = original.createDashboardSqliteDatabase(path)
      return new Proxy(real, {
        get(target, property) {
          if (property === 'exec') {
            return (sql: string) => {
              fault.executed.push(sql)
              if (fault.failOn !== undefined && sql === fault.failOn) {
                throw Object.assign(new Error('database or disk is full'), { errcode: 13 })
              }
              target.exec(sql)
            }
          }
          const value = Reflect.get(target, property, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    },
  }
})

const FIXTURES = fileURLToPath(new URL('../../../../../test-fixtures/', import.meta.url))
const TABLES = ['runs', 'run_members', 'run_steps', 'run_sub_actions', 'execution_logs', 'token_events', 'run_artifacts']

type Row = Record<string, unknown>

let root: string

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-qa-upgrade-v2-'))
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

afterEach(() => {
  fault.failOn = undefined
  fault.executed = []
})

const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex')

function storedCopy(folder: 'retried-test-run' | 'retried-suite-run', name: string): string {
  const source = join(FIXTURES, folder, 'runs.db')
  const manifest = JSON.parse(readFileSync(join(FIXTURES, folder, 'MANIFEST.json'), 'utf8')) as {
    files: Array<{ path: string; sha256: string }>
  }
  expect(sha256(source)).toBe(manifest.files.find((file) => file.path === 'runs.db')?.sha256)
  const dbPath = join(root, name, 'runs.db')
  mkdirSync(dirname(dbPath), { recursive: true })
  copyFileSync(source, dbPath)
  return dbPath
}

function withRaw<T>(dbPath: string, read: (raw: DashboardSqliteDatabase) => T): T {
  const raw = createDashboardSqliteDatabase(dbPath)
  try {
    return read(raw)
  } finally {
    raw.close()
  }
}

function rowsOf(raw: DashboardSqliteDatabase, table: string): Row[] {
  return raw.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() as Row[]
}

function snapshot(dbPath: string): { version: number; schema: unknown; rows: Record<string, Row[]> } {
  return withRaw(dbPath, (raw) => ({
    version: raw.pragma('user_version', { simple: true }) as number,
    schema: raw.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all(),
    rows: Object.fromEntries(TABLES.map((table) => [table, rowsOf(raw, table)])),
  }))
}

function without(rows: Row[], ...names: string[]): Row[] {
  return rows.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => !names.includes(key))))
}

function openOnce(dbPath: string): boolean {
  const db = new DashboardDatabase({ dbPath })
  try {
    return db.upgraded
  } finally {
    db.close()
  }
}

function expectUpgradedKeepingRows(dbPath: string, before: Record<string, Row[]>): void {
  withRaw(dbPath, (raw) => {
    expect(raw.pragma('user_version', { simple: true })).toBe(3)
    expect(raw.pragma('journal_mode', { simple: true })).toBe('wal')
    expect(raw.pragma('integrity_check', { simple: true })).toBe('ok')
    expect(raw.pragma('foreign_key_check')).toEqual([])

    for (const table of ['runs', 'token_events', 'run_artifacts']) {
      expect(rowsOf(raw, table), table).toEqual(before[table])
    }
    const members = rowsOf(raw, 'run_members')
    expect(without(members, 'infrastructure_json')).toEqual(before.run_members)
    expect(members.map((row) => row.infrastructure_json)).toEqual(members.map(() => null))

    const steps = rowsOf(raw, 'run_steps')
    expect(without(steps, 'attempt', 'ending_json')).toEqual(before.run_steps)
    expect(steps.map((row) => [row.attempt, row.ending_json])).toEqual(steps.map(() => [0, null]))

    const subActions = rowsOf(raw, 'run_sub_actions')
    expect(without(subActions, 'attempt')).toEqual(before.run_sub_actions)
    expect(subActions.map((row) => row.attempt)).toEqual(subActions.map(() => 0))

    const logs = rowsOf(raw, 'execution_logs')
    expect(without(logs, 'attempt')).toEqual(before.execution_logs)
    expect(logs.map((row) => row.attempt)).toEqual(logs.map(() => null))

    expect(rowsOf(raw, 'run_member_attempts')).toEqual([])
  })
}

function tableShape(raw: DashboardSqliteDatabase, table: string): unknown {
  const indexes = raw.prepare(`PRAGMA index_list(${table})`).all() as Array<{ name: string }>
  return {
    columns: raw.prepare(`PRAGMA table_info(${table})`).all(),
    foreignKeys: raw.prepare(`PRAGMA foreign_key_list(${table})`).all(),
    indexes: indexes
      .map((index) => ({ ...index, columns: raw.prepare(`PRAGMA index_info(${index.name})`).all() }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  }
}

function shapeOf(dbPath: string): Record<string, unknown> {
  return withRaw(dbPath, (raw) => {
    const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>)
      .map((row) => row.name)
    return Object.fromEntries(tables.map((table) => [table, tableShape(raw, table)]))
  })
}

function refusalOf(dbPath: string): Error {
  try {
    new DashboardDatabase({ dbPath }).close()
  } catch (error) {
    return error as Error
  }
  throw new Error(`${dbPath} opened`)
}

describe('a version 2 runs database is upgraded in place', () => {
  it("the released build's file opens at version 3 with every row it had", () => {
    const dbPath = storedCopy('retried-test-run', 'released')
    const before = snapshot(dbPath)
    expect(before.version).toBe(2)

    expect(openOnce(dbPath)).toBe(true)

    expectUpgradedKeepingRows(dbPath, before.rows)
    withRaw(dbPath, (raw) => {
      const retried = raw.prepare('SELECT attempts, retry_count FROM run_members WHERE test_index = 0').get()
      expect(retried).toEqual({ attempts: 2, retry_count: 1 })
    })
  })

  it('a second open of the upgraded file upgrades nothing and changes nothing', () => {
    const dbPath = storedCopy('retried-test-run', 'reopened')
    expect(openOnce(dbPath)).toBe(true)
    const after = snapshot(dbPath)

    expect(openOnce(dbPath)).toBe(false)

    expect(snapshot(dbPath)).toEqual(after)
  })

  it('the stored suite file opens at version 3 with every member, step and sub-action it had', () => {
    const dbPath = storedCopy('retried-suite-run', 'suite')
    const before = snapshot(dbPath)

    expect(openOnce(dbPath)).toBe(true)

    expectUpgradedKeepingRows(dbPath, before.rows)
    withRaw(dbPath, (raw) => {
      const members = raw.prepare('SELECT test_index, attempts FROM run_members ORDER BY test_index').all()
      expect(members).toEqual([
        { test_index: 0, attempts: 1 },
        { test_index: 1, attempts: 1 },
        { test_index: 2, attempts: 2 },
      ])
    })
  })

  it('hook log rows written before the upgrade keep every value and take no attempt', () => {
    const dbPath = storedCopy('retried-test-run', 'hooks')
    withRaw(dbPath, (raw) => {
      const runId = (raw.prepare('SELECT id FROM runs').get() as { id: string }).id
      const insert = raw.prepare(`INSERT INTO execution_logs
        (id, run_id, type, name, hook_id, phase, status, duration, stdout, test_index, step_index)
        VALUES (?, ?, 'hook', ?, ?, ?, 'passed', ?, ?, ?, NULL)`)
      insert.run(`${runId}:setup:seed:t0:0`, runId, 'seed', 'seed', 'setup', 120, 'seeded', 0)
      insert.run(`${runId}:teardown:clean:0`, runId, 'clean', 'clean', 'teardown', 40, 'cleaned', null)
    })
    const before = snapshot(dbPath)
    expect(before.rows.execution_logs).toHaveLength(2)

    expect(openOnce(dbPath)).toBe(true)

    expectUpgradedKeepingRows(dbPath, before.rows)
  })

  it('an upgrade that fails in the middle leaves the schema, the rows and version 2 as they were', () => {
    const dbPath = storedCopy('retried-test-run', 'failed')
    const before = snapshot(dbPath)
    const middle = Math.floor(UPGRADE_FROM_VERSION_2.length / 2)
    expect(middle).toBeGreaterThan(0)
    fault.failOn = UPGRADE_FROM_VERSION_2[middle]

    const error = refusalOf(dbPath)

    expect(fault.executed).toContain(UPGRADE_FROM_VERSION_2[middle - 1])
    expect(error).toBeInstanceOf(RunsDatabaseUpgradeFailedError)
    const failure = error as RunsDatabaseUpgradeFailedError
    expect(failure.dbPath).toBe(dbPath)
    expect((failure.cause as Error).message).toBe('database or disk is full')
    expect(failure.message).toBe(
      `The dashboard database ${dbPath} could not be upgraded to version 3: database or disk is full. `
        + 'The file is unchanged. Fix the cause, such as a full disk, and run the command again.',
    )
    expect(snapshot(dbPath)).toEqual(before)

    fault.failOn = undefined
    expect(openOnce(dbPath)).toBe(true)
    expectUpgradedKeepingRows(dbPath, before.rows)
  })

  it('a fresh file opens at version 3 with the same tables, columns, keys and indexes as an upgraded one', () => {
    const fresh = join(root, 'fresh', 'runs.db')
    expect(openOnce(fresh)).toBe(false)
    const upgraded = storedCopy('retried-test-run', 'shape')
    expect(openOnce(upgraded)).toBe(true)

    expect(withRaw(fresh, (raw) => raw.pragma('user_version', { simple: true }))).toBe(3)
    const shape = shapeOf(fresh)
    expect(Object.keys(shape)).toContain('run_member_attempts')
    expect(shapeOf(upgraded)).toEqual(shape)
  })

  it.each([
    [1, (dbPath: string) => `${dbPath} was written by an older agent-qa (runs database version 1). `
      + 'Delete it and run again; agent-qa creates a new one.'],
    [4, (dbPath: string) => `${dbPath}: SQLite database user_version 4 is not compatible with schema version 3. `
      + 'Remove the dashboard database or use a compatible agent-qa version.'],
  ])('a version %i file is refused by name and left byte for byte as it was', (version, message) => {
    const dbPath = storedCopy('retried-test-run', `refused-${version}`)
    withRaw(dbPath, (raw) => raw.exec(`PRAGMA user_version = ${version}`))
    const before = sha256(dbPath)

    const error = refusalOf(dbPath)

    expect(error.name).toBe('RunsDatabaseVersionRefusedError')
    expect(error.message).toBe(message(dbPath))
    expect(sha256(dbPath)).toBe(before)
    expect(existsSync(`${dbPath}-wal`)).toBe(false)
  })

  it('after the upgrade a step written without an attempt lands at attempt 0, and deleting a run removes its rows', () => {
    const dbPath = storedCopy('retried-test-run', 'writers')
    expect(openOnce(dbPath)).toBe(true)
    const runId = withRaw(dbPath, (raw) => {
      const id = (raw.prepare('SELECT id FROM runs').get() as { id: string }).id
      raw.prepare(`INSERT INTO run_steps
        (run_id, test_index, step_index, cache_status, verifier_verdict, self_heal_occurred, brief_digest)
        VALUES (?, 1, 9, 'miss', '{}', 0, 'digest')`).run(id)
      raw.prepare(`INSERT INTO run_member_attempts (run_id, test_index, attempt, outcome, duration_ms)
        VALUES (?, 0, 0, 'failed', 900)`).run(id)
      expect(raw.prepare('SELECT attempt FROM run_steps WHERE test_index = 1 AND step_index = 9').get())
        .toEqual({ attempt: 0 })
      return id
    })

    const db = new DashboardDatabase({ dbPath })
    try {
      expect(db.deleteRun(runId).deleted).toBe(true)
    } finally {
      db.close()
    }

    withRaw(dbPath, (raw) => {
      for (const table of ['run_members', 'run_steps', 'run_sub_actions', 'run_member_attempts']) {
        expect(raw.prepare(`SELECT count(*) AS count FROM ${table} WHERE run_id = ?`).get(runId), table)
          .toEqual({ count: 0 })
      }
    })
  })
})
