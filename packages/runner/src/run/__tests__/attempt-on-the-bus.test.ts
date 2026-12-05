// The member runner's own attempt loop over the real sink and a real bus: the attempt is read off
// the envelopes a subscriber receives, after every projection has run.
import { describe, expect, it } from 'vitest'
import type { LanguageModel } from 'ai'
import { makeScreenState } from '@vostride/agent-qa-ctrl/testing'
import type { PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import type { RunEventEnvelope, StepEvidence } from '@vostride/agent-qa-schema'
import type { StepResult } from '../../result.js'
import type { LoopPorts } from '../../loop/ports.js'
import type { StepContext } from '../../loop/types.js'
import { createRunEventBus } from '../bus.js'
import { createMemberEventSink } from '../event-sink.js'
import { runMemberTest } from '../member-runner.js'
import type { MemberRunConfig } from '../member-runner.js'
import { withCtrlSession } from '../../loop/__tests__/loop-harness.js'

const fakeModel = {} as unknown as LanguageModel

const evidence = {
  cacheStatus: 'miss',
  verifierVerdict: 'pass',
  servedBrief: { briefDigest: 'digest' },
} as unknown as StepEvidence

function adapter(): PlatformAdapter {
  return {
    platform: 'web',
    async setup() {},
    async cleanup() {},
    async observe() {
      return makeScreenState()
    },
    async execute() {
      return { success: true }
    },
  } as unknown as PlatformAdapter
}

function stepResult(status: StepResult['status']): StepResult {
  return {
    name: 'step',
    status,
    duration: 1,
    ...(status === 'failed' ? { error: 'boom' } : {}),
    trace: {
      observation: '',
      reasoning: '',
      plannedAction: { type: 'click', ref: 'e1' } as never,
      result: status === 'failed' ? 'failure' : 'success',
      screenStateBefore: '',
    },
  }
}

// Each step finalizes once through the loop's port, as the real loop does, then ends with the
// status the attempt's script gives it.
function executeStep(statusOf: (call: number) => StepResult['status']) {
  let call = 0
  return async (_instruction: string, ports: LoopPorts, _context: StepContext) => {
    const status = statusOf(call++)
    ports.events?.stepFinalized(evidence, { status, durationMs: 1 })
    return stepResult(status)
  }
}

async function run(
  statusOf: (call: number) => StepResult['status'],
  retries: number,
): Promise<RunEventEnvelope[]> {
  const bus = createRunEventBus({ runId: 'run-attempts' })
  const envelopes: RunEventEnvelope[] = []
  bus.subscribe(1, (event) => {
    envelopes.push(event)
  })
  const config: MemberRunConfig = withCtrlSession({
    adapter: adapter(),
    planner: { async plan() { return { plan: { reasoning: '', action: { type: 'click' }, stepComplete: true } } } } as never,
    plannerModel: fakeModel,
    verifierModel: fakeModel,
    sink: createMemberEventSink({ bus, mask: (text) => text, testIndex: 3 }),
    testIndex: 3,
    abortSignal: new AbortController().signal,
    retries,
    executeStep: executeStep(statusOf),
  })
  await runMemberTest({
    testId: 't_member',
    name: 'Member test',
    filePath: '/tests/member.yaml',
    steps: ['Open the page', 'Read the status'],
  }, config)
  return envelopes
}

function attemptOf(envelope: RunEventEnvelope): unknown {
  return (envelope.payload as { attempt?: unknown }).attempt
}

// The rule a reader applies to a record with no `attempt`: the last retry event for the test
// index, or 0.
function attemptByRetryEvents(envelopes: RunEventEnvelope[], index: number): number {
  let attempt = 0
  for (const envelope of envelopes.slice(0, index)) {
    if (envelope.type === 'testRetryScheduled'
      && (envelope.payload as { testIndex: number }).testIndex === 3) {
      attempt = (envelope.payload as { attempt: number }).attempt
    }
  }
  return attempt
}

describe('a retried test tells its attempts apart on the bus', () => {
  it('a test that fails once and passes tells its attempts apart on its finalized steps', async () => {
    // Attempt 0 fails its second step; attempt 1 passes both.
    const envelopes = await run(call => (call === 1 ? 'failed' : 'passed'), 1)
    const retryAt = envelopes.findIndex(e => e.type === 'testRetryScheduled')
    expect(retryAt).toBeGreaterThan(0)

    const before = envelopes.slice(0, retryAt).filter(e => e.type === 'stepFinalized')
    const after = envelopes.slice(retryAt).filter(e => e.type === 'stepFinalized')
    expect(before).toHaveLength(2)
    expect(after).toHaveLength(2)
    expect(before.map(attemptOf)).toEqual([0, 0])
    expect(after.map(attemptOf)).toEqual([1, 1])
  })

  it('stamps each finalized step with the attempt the retry events give its test index', async () => {
    const envelopes = await run(call => (call === 1 ? 'failed' : 'passed'), 1)
    const finalized = envelopes
      .map((envelope, index) => ({ envelope, index }))
      .filter(({ envelope }) => envelope.type === 'stepFinalized')
    expect(finalized.length).toBeGreaterThan(0)
    for (const { envelope, index } of finalized) {
      expect(attemptOf(envelope)).toBe(attemptByRetryEvents(envelopes, index))
    }
  })

  it('a test with no retry tells its attempts apart by stamping attempt 0', async () => {
    const envelopes = await run(() => 'passed', 0)
    const finalized = envelopes.filter(e => e.type === 'stepFinalized')
    expect(envelopes.some(e => e.type === 'testRetryScheduled')).toBe(false)
    expect(finalized.map(attemptOf)).toEqual([0, 0])
  })
})
