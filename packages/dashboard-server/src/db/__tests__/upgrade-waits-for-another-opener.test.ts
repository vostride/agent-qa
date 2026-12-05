// A busy BEGIN IMMEDIATE stands for another process holding the write lock for the 5 s
// busy_timeout, so each busy answer moves the clock the wait reads by that much.

import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  DashboardDatabase,
  RunsDatabaseUpgradeBusyError,
  RunsDatabaseUpgradeFailedError,
} from '../database.js'
import { createDashboardSqliteDatabase } from '../sqlite.js'

const busy = vi.hoisted(() => ({
  answers: 0,
  begins: 0,
  clock: 0,
  meanwhile: undefined as (() => void) | undefined,
}))

vi.mock('../sqlite.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../sqlite.js')>()
  return {
    ...original,
    createDashboardSqliteDatabase: (path: string) => {
      const real = original.createDashboardSqliteDatabase(path)
      return new Proxy(real, {
        get(target, property) {
          if (property === 'transaction') {
            return <T>(operation: () => T, options?: { immediate?: boolean }) => {
              const run = target.transaction(operation, options)
              return () => {
                if (options?.immediate === true && busy.answers > 0) {
                  busy.answers -= 1
                  busy.begins += 1
                  const meanwhile = busy.meanwhile
                  busy.meanwhile = undefined
                  meanwhile?.()
                  busy.clock += 5000
                  throw Object.assign(new Error('database is locked'), { errcode: 5 })
                }
                return run()
              }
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

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agent-qa-upgrade-wait-'))
  busy.answers = 0
  busy.begins = 0
  busy.clock = 0
  busy.meanwhile = undefined
  vi.spyOn(Date, 'now').mockImplementation(() => busy.clock)
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex')

function storedVersion2Copy(): string {
  const source = join(FIXTURES, 'retried-test-run', 'runs.db')
  const manifest = JSON.parse(readFileSync(join(FIXTURES, 'retried-test-run', 'MANIFEST.json'), 'utf8')) as {
    files: Array<{ path: string; sha256: string }>
  }
  expect(sha256(source)).toBe(manifest.files.find((file) => file.path === 'runs.db')?.sha256)
  const dbPath = join(dir, 'runs.db')
  mkdirSync(dirname(dbPath), { recursive: true })
  copyFileSync(source, dbPath)
  return dbPath
}

function versionOf(dbPath: string): number {
  const raw = createDashboardSqliteDatabase(dbPath)
  try {
    return raw.pragma('user_version', { simple: true }) as number
  } finally {
    raw.close()
  }
}

describe('an opener that finds another process upgrading the file', () => {
  it('waits while the other process finishes the upgrade and then opens the file without upgrading it', () => {
    const dbPath = storedVersion2Copy()
    let otherUpgraded: boolean | undefined
    busy.answers = 1
    busy.meanwhile = () => {
      const other = new DashboardDatabase({ dbPath })
      otherUpgraded = other.upgraded
      other.close()
    }

    const db = new DashboardDatabase({ dbPath })
    try {
      expect(busy.begins, 'busy answers given').toBe(1)
      expect(otherUpgraded, 'the other opener upgraded the file').toBe(true)
      expect(db.upgraded, 'the waiting opener upgraded the file').toBe(false)
      expect(db.getRuns().length, 'runs in the stored file').toBe(1)
    } finally {
      db.close()
    }
    expect(versionOf(dbPath)).toBe(3)
  })

  it('names the file and says another process is upgrading when the lock outlasts the bound', () => {
    const dbPath = storedVersion2Copy()
    busy.answers = Number.POSITIVE_INFINITY
    let thrown: unknown

    try {
      new DashboardDatabase({ dbPath }).close()
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(RunsDatabaseUpgradeBusyError)
    expect(thrown).not.toBeInstanceOf(RunsDatabaseUpgradeFailedError)
    expect((thrown as Error).name).toBe('RunsDatabaseUpgradeBusyError')
    expect((thrown as RunsDatabaseUpgradeBusyError).dbPath).toBe(dbPath)
    expect((thrown as Error).message).toBe(
      `Another agent-qa process is upgrading the dashboard database at ${dbPath}. `
        + 'Run the command again in a moment.',
    )
    expect(busy.clock, 'time the busy answers stood for').toBeGreaterThanOrEqual(60_000)
    expect(busy.clock, 'time the busy answers stood for').toBeLessThan(70_000)

    busy.answers = 0
    expect(versionOf(dbPath)).toBe(2)
    const db = new DashboardDatabase({ dbPath })
    try {
      expect(db.upgraded).toBe(true)
    } finally {
      db.close()
    }
  })

  it('leaves a busy first open of a fresh file to SQLite, as before', () => {
    busy.answers = 1
    let thrown: unknown

    try {
      new DashboardDatabase({ dbPath: join(dir, 'fresh', 'runs.db') }).close()
    } catch (error) {
      thrown = error
    }

    expect(busy.begins).toBe(1)
    expect(thrown).not.toBeInstanceOf(RunsDatabaseUpgradeBusyError)
    expect((thrown as { errcode?: unknown }).errcode).toBe(5)
    expect((thrown as Error).message).toBe('database is locked')
  })
})
