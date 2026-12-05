import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import type { RunEventEnvelope, RunEventPayload } from '@vostride/agent-qa-schema'

import {
  createInitialRunStreamState,
  reduceRunStream,
  type RunStreamState,
} from '@/lib/run-stream-reducer'

interface StoredFile {
  path: string
  sha256: string
  bytes: number
}

const FIXTURES = new URL('../../../../../test-fixtures/', import.meta.url)

function stored(folder: string) {
  const bytes = readFileSync(new URL(`${folder}/events.jsonl`, FIXTURES))
  const manifestText = readFileSync(new URL(`${folder}/MANIFEST.json`, FIXTURES), 'utf8')
  const manifest = JSON.parse(manifestText) as { files: StoredFile[] }
  const envelopes = bytes
    .toString('utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as RunEventEnvelope)
  return { bytes, manifest, envelopes }
}

const RELEASED = stored('retried-test-run')
const SUITE = stored('retried-suite-run')

function fold(envelopes: readonly RunEventEnvelope[]): RunStreamState {
  let state = createInitialRunStreamState()
  for (const one of envelopes) state = reduceRunStream(state, one, 1_000)
  return state
}

const seqOfRetry = (envelopes: readonly RunEventEnvelope[]) =>
  envelopes.find((one) => one.type === 'testRetryScheduled')!.seq

const STAMPED_TYPES = new Set([
  'testStarted',
  'stepStarted',
  'stepFinalized',
  'subActionRecorded',
  'testFinished',
])

// The reader's rule written onto the events: the last retry event's attempt for the test, else 0.
function stamped(envelopes: readonly RunEventEnvelope[]): RunEventEnvelope[] {
  const attempts = new Map<number, number>()
  return envelopes.map((one) => {
    const payload = one.payload as unknown as Record<string, unknown>
    const testIndex = payload.testIndex as number
    if (one.type === 'testRetryScheduled') attempts.set(testIndex, payload.attempt as number)
    if (!STAMPED_TYPES.has(one.type)) return one
    const attempt = attempts.get(testIndex) ?? 0
    return { ...one, payload: { ...payload, attempt } as unknown as RunEventPayload }
  })
}

describe('a stream recorded before attempts were stamped folds into its attempts', () => {
  it('reads each events file recorded before attempts were stamped as its manifest holds it', () => {
    for (const { bytes, manifest } of [RELEASED, SUITE]) {
      const entry = manifest.files.find((file) => file.path === 'events.jsonl')
      expect(entry).toBeDefined()
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(entry!.sha256)
      expect(bytes.byteLength).toBe(entry!.bytes)
    }
  })

  it('folds the released test, recorded before attempts were stamped, into one ended attempt', () => {
    const { envelopes } = RELEASED
    const memberEvents = envelopes.filter((one) => STAMPED_TYPES.has(one.type))
    expect(memberEvents.some((one) => 'attempt' in (one.payload as object))).toBe(false)

    const state = fold(envelopes)
    const retry = seqOfRetry(envelopes)
    const beforeRetry = fold(envelopes.filter((one) => one.seq < retry))

    expect(Object.keys(state.endedAttempts)).toEqual(['0'])
    expect(state.endedAttempts[0]).toHaveLength(1)
    const ended = state.endedAttempts[0]![0]!
    expect(ended.attempt).toBe(0)
    expect(ended.steps).toEqual(beforeRetry.steps.filter((row) => row.testIndex === 0))
    expect(ended.steps.map((row) => row.status)).toEqual(['passed', 'failed'])
    expect(ended.members[0]?.name).toBe('The status page reads OK')

    const running = state.steps.filter((row) => row.testIndex === 0)
    expect(running.map((row) => [row.status, row.ticks])).toEqual([['passed', 1], ['passed', 2]])
    expect(state.members[0]?.outcome).toBe('passed')
    expect(state.retries[0]).toMatchObject({ attempt: 1, maxAttempts: 2 })
    expect(state.retries[0]?.reason).toMatch(/^Step 2\/2 /u)
    expect(state.retries[0]?.failedTestName).toBeUndefined()
  })

  it('folds the suite from main, recorded before attempts were stamped, into one ended attempt', () => {
    const { envelopes } = SUITE
    const memberEvents = envelopes.filter((one) => STAMPED_TYPES.has(one.type))
    expect(memberEvents.some((one) => 'attempt' in (one.payload as object))).toBe(false)
    expect(envelopes.filter((one) => one.type === 'testRetryScheduled')).toHaveLength(3)

    const state = fold(envelopes)
    const retry = seqOfRetry(envelopes)
    const beforeRetry = fold(envelopes.filter((one) => one.seq < retry))

    expect(Object.keys(state.endedAttempts)).toEqual(['0'])
    expect(state.endedAttempts[0]).toHaveLength(1)
    const ended = state.endedAttempts[0]![0]!
    expect(ended.attempt).toBe(0)
    expect([0, 1, 2].map((testIndex) => ended.members[testIndex]?.outcome))
      .toEqual(['passed', 'passed', 'failed'])
    expect(ended.steps).toEqual(beforeRetry.steps)

    expect(Object.keys(state.retries)).toEqual(['0'])
    expect(state.retries[0]).toMatchObject({
      attempt: 1,
      maxAttempts: 2,
      failedTestIndex: 2,
      failedTestName: 'The service status reads OK',
    })
    expect([0, 1, 2].map((testIndex) => state.members[testIndex]?.outcome))
      .toEqual(['passed', 'passed', 'passed'])
  })

  it('folds each stream recorded before attempts were stamped as it folds them stamped', () => {
    for (const { envelopes } of [RELEASED, SUITE]) {
      const withAttempts = stamped(envelopes)
      expect(withAttempts.some((one) => 'attempt' in (one.payload as object))).toBe(true)
      expect(fold(withAttempts)).toEqual(fold(envelopes))
    }
  })
})
