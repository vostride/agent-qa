// Event streams recorded before members' events carried an attempt, fed through the dashboard's
// ingest line by line: the reader rule files each row under the attempt its retry events imply.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RunEventEnvelope, RunEventType } from '@vostride/agent-qa-schema'
import { DashboardDatabase } from '../../db/database.js'
import { createDashboardRunIngest } from '../dashboard-subscriber.js'

interface StoredRun {
  folder: string
  bytes: Buffer
  envelopes: RunEventEnvelope[]
  manifest: {
    frozen: boolean
    files: { path: string; sha256: string; bytes: number }[]
    pins: { runIds: string[]; members: { testIndex: number; attempts: number; retried: boolean }[] }
  }
}

function readStoredRun(folder: string): StoredRun {
  const dir = new URL(`../../../../../test-fixtures/${folder}/`, import.meta.url)
  const bytes = readFileSync(new URL('events.jsonl', dir))
  const envelopes = bytes.toString('utf8').split('\n').filter(line => line.trim() !== '')
    .map(line => JSON.parse(line) as RunEventEnvelope)
  const manifest = JSON.parse(readFileSync(new URL('MANIFEST.json', dir), 'utf8')) as StoredRun['manifest']
  return { folder, bytes, envelopes, manifest }
}

const releasedTestRun = readStoredRun('retried-test-run')
const mainSuiteRun = readStoredRun('retried-suite-run')

let db: DashboardDatabase

beforeEach(() => {
  db = new DashboardDatabase({ dbPath: ':memory:' })
})

afterEach(() => {
  db.close()
})

function ingestAll(runId: string, envelopes: readonly RunEventEnvelope[]): void {
  const ingest = createDashboardRunIngest({ db, runId, now: () => '2026-12-05T00:00:00.000Z' })
  for (const envelope of envelopes) ingest.handler(envelope)
}

type Payload = { testIndex?: number; stepIndex?: number; subActionIndex?: number; status?: string }

// The attempt each step and sub-action belongs to, counted from the retry events before it.
function expectedRows(envelopes: readonly RunEventEnvelope[], type: 'stepFinalized' | 'subActionRecorded') {
  const retries = new Map<number, number>()
  const rows: number[][] = []
  for (const envelope of envelopes) {
    const payload = envelope.payload as Payload
    if (envelope.type === 'testRetryScheduled') {
      retries.set(payload.testIndex!, (retries.get(payload.testIndex!) ?? 0) + 1)
    }
    if (envelope.type !== type) continue
    const attempt = retries.get(payload.testIndex!) ?? 0
    rows.push(type === 'stepFinalized'
      ? [payload.testIndex!, attempt, payload.stepIndex!]
      : [payload.testIndex!, attempt, payload.stepIndex!, payload.subActionIndex!])
  }
  return rows.sort(compareRows)
}

function compareRows(a: number[], b: number[]): number {
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return a[index]! - b[index]!
  }
  return 0
}

function storedRows(runId: string, table: 'run_steps' | 'run_sub_actions') {
  const columns = table === 'run_steps'
    ? 'test_index, attempt, step_index'
    : 'test_index, attempt, step_index, sub_action_index'
  const rows = db['db'].prepare(`SELECT ${columns} FROM ${table} WHERE run_id = ?`).all(runId) as
    Array<Record<string, number>>
  return rows.map(row => Object.values(row)).sort(compareRows)
}

function attemptRows(runId: string, testIndex: number) {
  return (db['db'].prepare(
    'SELECT attempt, outcome FROM run_member_attempts WHERE run_id = ? AND test_index = ? ORDER BY attempt',
  ).all(runId, testIndex) as Array<{ attempt: number; outcome: string | null }>)
    .map(row => [row.attempt, row.outcome])
}

function memberEvents(envelopes: readonly RunEventEnvelope[]) {
  const stamped: RunEventType[] = ['testStarted', 'testFinished', 'stepStarted', 'stepFinalized', 'subActionRecorded', 'hookFinished']
  return envelopes.filter(envelope => stamped.includes(envelope.type))
}

describe('events recorded before attempts were stamped', () => {
  it.each([releasedTestRun, mainSuiteRun])('the stored events of $folder match their manifest', stored => {
    expect(stored.manifest.frozen).toBe(true)
    expect(stored.manifest.files.find(file => file.path === 'events.jsonl')).toEqual({
      path: 'events.jsonl',
      sha256: createHash('sha256').update(stored.bytes).digest('hex'),
      bytes: stored.bytes.length,
    })
    expect(memberEvents(stored.envelopes).some(envelope => 'attempt' in envelope.payload)).toBe(false)
  })

  it("the released build's events, recorded before attempts were stamped, file the retried test's rows under attempts 0 and 1", () => {
    const runId = releasedTestRun.manifest.pins.runIds[0]!
    ingestAll(runId, releasedTestRun.envelopes)

    const steps = storedRows(runId, 'run_steps')
    expect(steps).toEqual(expectedRows(releasedTestRun.envelopes, 'stepFinalized'))
    expect(steps.filter(row => row[0] === 0)).toEqual([[0, 0, 0], [0, 0, 1], [0, 1, 0], [0, 1, 1]])
    expect(storedRows(runId, 'run_sub_actions'))
      .toEqual(expectedRows(releasedTestRun.envelopes, 'subActionRecorded'))

    expect(attemptRows(runId, 0).map(row => row[0])).toEqual([0, 1])
    expect(attemptRows(runId, 0).at(-1)).toEqual([1, 'passed'])
    expect(attemptRows(runId, 1)).toEqual([[0, 'passed']])

    const detail = db.readRunDetailRows(runId)!
    expect(detail.members.map(member => [member.testIndex, member.attempts, member.outcome]))
      .toEqual(releasedTestRun.manifest.pins.members.map(pin => [pin.testIndex, pin.attempts, 'passed']))
    const retried = detail.steps.filter(step => step.testIndex === 0)
    expect(retried.map(step => [step.stepIndex, step.status])).toEqual([[0, 'passed'], [1, 'passed']])
    expect(detail.subActions.filter(one => one.testIndex === 0)).toHaveLength(
      expectedRows(releasedTestRun.envelopes, 'subActionRecorded').filter(row => row[0] === 0 && row[1] === 1).length,
    )
  })

  it("the suite's events from main, recorded before attempts were stamped, file each run of the suite under its attempt", () => {
    const runId = mainSuiteRun.manifest.pins.runIds[0]!
    ingestAll(runId, mainSuiteRun.envelopes)

    const steps = storedRows(runId, 'run_steps')
    expect(steps).toEqual(expectedRows(mainSuiteRun.envelopes, 'stepFinalized'))
    expect(storedRows(runId, 'run_sub_actions'))
      .toEqual(expectedRows(mainSuiteRun.envelopes, 'subActionRecorded'))
    for (const testIndex of [0, 1, 2]) {
      expect(new Set(steps.filter(row => row[0] === testIndex).map(row => row[1]))).toEqual(new Set([0, 1]))
    }

    expect(attemptRows(runId, 0)).toEqual([[0, 'passed'], [1, 'passed']])
    expect(attemptRows(runId, 1)).toEqual([[0, 'passed'], [1, 'passed']])
    expect(attemptRows(runId, 2)).toEqual([[0, 'failed'], [1, 'passed']])

    const detail = db.readRunDetailRows(runId)!
    expect(detail.members.map(member => [member.testIndex, member.attempts]))
      .toEqual(mainSuiteRun.manifest.pins.members.map(pin => [pin.testIndex, pin.attempts]))
    const lastAttemptSteps = steps.filter(row => row[1] === 1).map(row => [row[0], row[2]])
    expect(detail.steps.map(step => [step.testIndex, step.stepIndex])).toEqual(lastAttemptSteps)
    expect(detail.steps.find(step => step.testIndex === 2)?.status).toBe('passed')
  })

  it('a member skipped in the first run of a suite, in events recorded before attempts were stamped, keeps a skipped row for it', () => {
    // Neither stored stream skips a member, so these envelopes are built here, with no attempt.
    let seq = 0
    const ev = (type: RunEventType, payload: Record<string, unknown> = {}): RunEventEnvelope =>
      ({ seq: ++seq, ts: seq, runId: 'run-bus', type, payload }) as RunEventEnvelope
    const runId = 'r_skipped-alpha-bravo-charlie-delta-echo-foxtrot-golf-hotel-india'
    const step = (testIndex: number, status: string) => ev('stepFinalized', {
      testIndex, stepIndex: 0, cacheStatus: 'miss', verifierVerdict: { pass: status === 'passed', reasoning: '' },
      selfHealOccurred: false, briefDigest: 'brief', status,
    })
    ingestAll(runId, [
      ev('runStarted', {}),
      ev('testStarted', { testId: 't-0', testIndex: 0, name: 'Test 0' }),
      step(0, 'failed'),
      ev('testFinished', { testId: 't-0', testIndex: 0, outcome: 'failed', durationMs: 100 }),
      ev('testFinished', { testId: 't-1', testIndex: 1, outcome: 'skipped', name: 'Test 1' }),
      ...[0, 1].map(testIndex => ev('testRetryScheduled', {
        testId: `t-${String(testIndex)}`, testIndex, attempt: 1, maxAttempts: 2, failedTestIndex: 0,
      })),
      ...[0, 1].flatMap(testIndex => [
        ev('testStarted', { testId: `t-${String(testIndex)}`, testIndex, name: `Test ${String(testIndex)}` }),
        step(testIndex, 'passed'),
        ev('testFinished', { testId: `t-${String(testIndex)}`, testIndex, outcome: 'passed', durationMs: 100 }),
      ]),
    ])

    expect(attemptRows(runId, 0)).toEqual([[0, 'failed'], [1, 'passed']])
    expect(attemptRows(runId, 1)).toEqual([[0, 'skipped'], [1, 'passed']])
    expect(storedRows(runId, 'run_steps')).toEqual([[0, 0, 0], [0, 1, 0], [1, 1, 0]])
    const detail = db.readRunDetailRows(runId)!
    expect(detail.members.map(member => [member.testIndex, member.attempts])).toEqual([[0, 2], [1, 1]])
    expect(detail.steps.map(one => [one.testIndex, one.status])).toEqual([[0, 'passed'], [1, 'passed']])
  })
})
