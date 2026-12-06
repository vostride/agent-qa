import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RunDetailProjectionSchema } from '@vostride/agent-qa-schema'

import { DashboardDatabase } from '../database.js'
import { createDashboardSqliteDatabase } from '../sqlite.js'

const FIXTURES = fileURLToPath(new URL('../../../../../test-fixtures/', import.meta.url))
const sha = 'c'.repeat(64)
const recording = {
  state: 'present', ref: { id: `recording:${sha}`, sha }, contentType: 'video/webm', byteLength: 4096,
} as const
const infrastructure = { cause: 'session-disconnected', message: 'The browser session ended.' } as const

let db: DashboardDatabase

beforeEach(() => {
  db = new DashboardDatabase({ dbPath: ':memory:' })
})

afterEach(() => {
  db.close()
})

function insertRun(): string {
  return db.insertRun({
    name: 'Checkout', status: 'passed', duration: 5000,
    startedAt: '2026-03-01T10:00:00Z', endedAt: '2026-03-01T10:00:05Z',
  })
}

function step(runId: string, testIndex: number, attempt: number, stepIndex: number, status: string) {
  db.insertRunStep({
    runId, testIndex, attempt, stepIndex, status, stepText: `step ${stepIndex} of attempt ${attempt}`,
    cacheStatus: 'miss', verifierVerdict: { pass: status === 'passed', reasoning: 'read' },
    selfHealOccurred: false, briefDigest: 'digest',
  })
}

function subAction(runId: string, testIndex: number, attempt: number, plan: string) {
  db.insertRunSubAction({
    runId, testIndex, attempt, stepIndex: 0, subActionIndex: 0, plan,
    plannedAction: { type: 'click', ref: 'e2' }, result: { success: true }, screenStateHash: 'd'.repeat(64),
  })
}

function retriedMember(runId: string): void {
  db.upsertRunMember({ runId, testIndex: 0, name: 'Checkout', outcome: 'passed', durationMs: 900 })
  db.upsertRunMemberAttempt({
    runId, testIndex: 0, attempt: 0, outcome: 'failed', durationMs: 1200,
    failureSummary: 'The cart is empty.', recording, infrastructure,
  })
  db.upsertRunMemberAttempt({ runId, testIndex: 0, attempt: 1, outcome: 'passed', durationMs: 900 })
  step(runId, 0, 0, 0, 'passed')
  step(runId, 0, 0, 1, 'failed')
  step(runId, 0, 1, 0, 'passed')
  step(runId, 0, 1, 1, 'passed')
  subAction(runId, 0, 0, 'Click Pay')
  subAction(runId, 0, 1, 'Click Pay again')
}

describe('the run-detail read of a retried run', () => {
  it('holds the last attempt at the top level and the earlier attempt beside it, each row with its attempt', () => {
    const runId = insertRun()
    retriedMember(runId)
    const rows = db.readRunDetailRows(runId)!

    expect(rows.members).toEqual([{
      testIndex: 0, name: 'Checkout', outcome: 'passed', durationMs: 900, attempts: 1,
      attempt: 1, attemptDurationMs: 900,
    }])
    expect(rows.steps.map(one => [one.stepIndex, one.status, one.stepText])).toEqual([
      [0, 'passed', 'step 0 of attempt 1'], [1, 'passed', 'step 1 of attempt 1'],
    ])
    expect(rows.subActions.map(one => one.plan)).toEqual(['Click Pay again'])

    expect(rows.earlierAttempts?.members).toEqual([{
      testIndex: 0, attempt: 0, outcome: 'failed', durationMs: 1200,
      failureSummary: 'The cart is empty.', recording, infrastructure,
    }])
    expect(rows.earlierAttempts?.steps.map(one => [one.attempt, one.stepIndex, one.status, one.stepText])).toEqual([
      [0, 0, 'passed', 'step 0 of attempt 0'], [0, 1, 'failed', 'step 1 of attempt 0'],
    ])
    expect(rows.earlierAttempts?.subActions.map(one => [one.attempt, one.plan])).toEqual([[0, 'Click Pay']])
  })

  it('lists each step index of a retried member once at the top level', () => {
    const runId = insertRun()
    retriedMember(runId)
    const indexes = db.readRunDetailRows(runId)!.steps.map(one => `${one.testIndex}:${one.stepIndex}`)
    expect(indexes).toEqual([...new Set(indexes)])
  })

  it('puts the rows of a member skipped in its last attempt under its earlier attempt', () => {
    const runId = insertRun()
    db.upsertRunMember({ runId, testIndex: 1, name: 'Receipt', outcome: 'skipped' })
    db.upsertRunMemberAttempt({ runId, testIndex: 1, attempt: 0, outcome: 'failed', durationMs: 300 })
    db.upsertRunMemberAttempt({ runId, testIndex: 1, attempt: 1, outcome: 'skipped' })
    step(runId, 1, 0, 0, 'failed')
    subAction(runId, 1, 0, 'Open the receipt')
    const rows = db.readRunDetailRows(runId)!

    expect(rows.members).toEqual([{ testIndex: 1, name: 'Receipt', outcome: 'skipped', attempts: 1, attempt: 1 }])
    expect(rows.steps).toEqual([])
    expect(rows.subActions).toEqual([])
    expect(rows.earlierAttempts?.members).toEqual([{ testIndex: 1, attempt: 0, outcome: 'failed', durationMs: 300 }])
    expect(rows.earlierAttempts?.steps.map(one => [one.attempt, one.stepIndex])).toEqual([[0, 0]])
    expect(rows.earlierAttempts?.subActions.map(one => [one.attempt, one.plan])).toEqual([[0, 'Open the receipt']])
  })

  it('reads a run with no retry with the keys it always had', () => {
    const runId = insertRun()
    db.upsertRunMember({ runId, testIndex: 0, name: 'Checkout', outcome: 'passed', durationMs: 700 })
    db.upsertRunMemberAttempt({ runId, testIndex: 0, attempt: 0, outcome: 'passed', durationMs: 700 })
    step(runId, 0, 0, 0, 'passed')
    subAction(runId, 0, 0, 'Click Pay')
    const rows = db.readRunDetailRows(runId)!

    expect(Object.keys(rows).sort()).toEqual(['members', 'runId', 'steps', 'subActions'])
    expect(rows.members).toEqual([{ testIndex: 0, name: 'Checkout', outcome: 'passed', durationMs: 700, attempts: 1 }])
    expect(Object.keys(rows.steps[0]!)).not.toContain('attempt')
  })

  it('passes the strict projection with its earlier attempts, and refuses an unknown key inside them', () => {
    const runId = insertRun()
    retriedMember(runId)
    const rows = db.readRunDetailRows(runId)!
    const projection = { ...rows, tokens: { measuredSteps: 0, unmeasuredSteps: 4 } }
    expect(RunDetailProjectionSchema.parse(projection)).toEqual(projection)

    const earlier = rows.earlierAttempts!
    const stray = { ...projection, earlierAttempts: { ...earlier, steps: [{ ...earlier.steps[0]!, stray: true }] } }
    expect(RunDetailProjectionSchema.safeParse(stray).success).toBe(false)
    const strayMember = { ...projection, earlierAttempts: { ...earlier, members: [{ ...earlier.members[0]!, stray: true }] } }
    expect(RunDetailProjectionSchema.safeParse(strayMember).success).toBe(false)
  })
})

describe('a retry written while the run is read', () => {
  let root: string
  const handles: DashboardDatabase[] = []

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agent-qa-run-detail-snapshot-'))
  })

  afterEach(() => {
    for (const handle of handles.splice(0)) handle.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('answers from the state before the write, and the next read from the state after it', () => {
    const dbPath = join(root, 'runs.db')
    const reader = new DashboardDatabase({ dbPath })
    handles.push(reader)
    const writer = new DashboardDatabase({ dbPath })
    handles.push(writer)
    const runId = writer.insertRun({
      name: 'Checkout', status: 'running', duration: 0,
      startedAt: '2026-03-01T10:00:00Z', endedAt: '2026-03-01T10:00:00Z',
    })
    writer.upsertRunMember({ runId, testIndex: 0, name: 'Checkout', outcome: 'failed', durationMs: 1200 })
    writer.upsertRunMemberAttempt({ runId, testIndex: 0, attempt: 0, outcome: 'failed', durationMs: 1200 })
    for (const stepIndex of [0, 1]) {
      writer.insertRunStep({
        runId, testIndex: 0, attempt: 0, stepIndex, status: 'failed', stepText: `step ${stepIndex}`,
        cacheStatus: 'miss', verifierVerdict: null, selfHealOccurred: false, briefDigest: 'digest',
      })
    }

    let retried = false
    const connection = reader['db']
    reader['db'] = new Proxy(connection, {
      get(target, property) {
        if (property === 'prepare') {
          return (sql: string) => {
            if (!retried && sql.includes('last_attempts')) {
              retried = true
              writer.upsertRunMemberAttempt({ runId, testIndex: 0, attempt: 1 })
              writer.clearRunMemberOutcome(runId, 0)
              writer.insertRunStep({
                runId, testIndex: 0, attempt: 1, stepIndex: 0, status: 'passed', stepText: 'step 0 again',
                cacheStatus: 'miss', verifierVerdict: null, selfHealOccurred: false, briefDigest: 'digest',
              })
            }
            return target.prepare(sql)
          }
        }
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })

    const before = reader.readRunDetailRows(runId)!
    expect(retried).toBe(true)
    expect(before.members).toEqual([
      { testIndex: 0, name: 'Checkout', outcome: 'failed', durationMs: 1200, attempts: 1 },
    ])
    expect(before.steps.map(one => [one.stepIndex, one.stepText])).toEqual([[0, 'step 0'], [1, 'step 1']])
    expect(Object.hasOwn(before, 'earlierAttempts')).toBe(false)

    const after = reader.readRunDetailRows(runId)!
    expect(after.members).toEqual([{ testIndex: 0, name: 'Checkout', attempts: 1, attempt: 1 }])
    expect(after.steps.map(one => [one.stepIndex, one.stepText])).toEqual([[0, 'step 0 again']])
    expect(after.earlierAttempts?.members).toEqual([
      { testIndex: 0, attempt: 0, outcome: 'failed', durationMs: 1200 },
    ])
    expect(after.earlierAttempts?.steps.map(one => [one.attempt, one.stepIndex])).toEqual([[0, 0], [0, 1]])
  })
})

describe('a retried run in a database upgraded from version 2', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agent-qa-run-detail-attempts-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('reads as one attempt: the retried member has attempts 2 and its steps are the stored ones', () => {
    const dbPath = join(root, 'runs.db')
    copyFileSync(join(FIXTURES, 'retried-test-run', 'runs.db'), dbPath)
    const raw = createDashboardSqliteDatabase(dbPath)
    const stored = raw.prepare(
      'SELECT run_id, test_index, step_index, status, step_text FROM run_steps ORDER BY test_index, step_index',
    ).all() as Array<{ run_id: string; test_index: number; step_index: number; status: string; step_text: string }>
    expect(raw.pragma('user_version', { simple: true })).toBe(2)
    raw.close()

    const upgraded = new DashboardDatabase({ dbPath })
    try {
      expect(upgraded.upgraded).toBe(true)
      const runId = stored[0]!.run_id
      const rows = upgraded.readRunDetailRows(runId)!
      expect(rows.members.map(one => [one.testIndex, one.attempts])).toEqual([[0, 2], [1, 1]])
      expect(rows.members.some(one => Object.hasOwn(one, 'attempt'))).toBe(false)
      expect(Object.hasOwn(rows, 'earlierAttempts')).toBe(false)
      expect(rows.steps.map(one => [one.testIndex, one.stepIndex, one.status, one.stepText]))
        .toEqual(stored.map(one => [one.test_index, one.step_index, one.status, one.step_text]))
    } finally {
      upgraded.close()
    }
  })
})
