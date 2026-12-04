// The real run shell over the real suite lifecycle and member executor, as `agent-qa run` composes them.
import { describe, expect, it } from 'vitest'

import { startRun } from '@vostride/agent-qa-runner'
import type { RunConfig, RunMemberDescriptor, StepResult, TestResult } from '@vostride/agent-qa-runner'
import type { RunEventEnvelope } from '@vostride/agent-qa-schema'

import {
  buildSuiteMemberExecutor,
  createSuiteLifecycle,
  SUITE_LIFECYCLE_LANE,
} from '../run-composition.js'
import type { SuiteLifecycleHooks, SuiteMemberBinding } from '../run-composition.js'

const SUITE = 'suite-checkout'

function step(overrides: Partial<StepResult> = {}): StepResult {
  return { name: 'a step', status: 'passed', duration: 1, ...overrides }
}

function passResult(name: string): TestResult {
  return { name, filePath: `${name}.test.ts`, status: 'passed', steps: [step()], duration: 1 }
}

function failResult(name: string): TestResult {
  return {
    name,
    filePath: `${name}.test.ts`,
    status: 'failed',
    steps: [step({ status: 'failed', error: 'the total did not match' })],
    duration: 1,
    failureSummary: 'the total did not match',
  }
}

function loggingHooks(log: string[]): SuiteLifecycleHooks {
  return {
    async setup() {
      log.push('setup')
    },
    async endAttempt() {
      log.push('attempt-end')
    },
    async teardown() {
      log.push('teardown')
    },
  }
}

// The third member fails on its first call and passes on every later one.
function threeMemberSuite(input: { retries: number }) {
  const log: string[] = []
  const calls: string[] = []
  const lifecycle = createSuiteLifecycle()
  const hooks = loggingHooks(log)
  const ids = ['one', 'two', 'three']
  const callsOf = new Map<string, number>()
  const bindings: SuiteMemberBinding[] = ids.map((id) => ({
    suiteKey: SUITE,
    hooks,
    async run() {
      calls.push(id)
      const count = (callsOf.get(id) ?? 0) + 1
      callsOf.set(id, count)
      return id === 'three' && count === 1 ? failResult(id) : passResult(id)
    },
  }))
  const members: RunMemberDescriptor[] = ids.map((id) => ({
    testId: id,
    name: `test ${id}`,
    filePath: `${id}.test.ts`,
    failFastGroup: SUITE,
    exclusiveLane: SUITE_LIFECYCLE_LANE,
  }))
  const config: RunConfig = {
    runId: 'run-suite-retry' as RunConfig['runId'],
    scope: { tier: 'suite', key: 'checkout' },
    executionContext: 'local-headless',
    buildOrdinal: 1,
    configDigests: { suiteConfigDigest: 'suite-d', testConfigDigest: 'test-d' },
    members,
    executor: buildSuiteMemberExecutor({ lifecycle, bindings }),
    groupAttempts: {
      retriesFor: () => input.retries,
      restart: (group) => lifecycle.restart(group),
    },
  }
  return { config, lifecycle, log, calls }
}

async function runToEnd(config: RunConfig, lifecycle: { finalize(): Promise<void> }) {
  const session = startRun(config)
  const events: RunEventEnvelope[] = []
  session.subscribe(1, (event) => events.push(event))
  const completion = await session.done
  await lifecycle.finalize()
  return { completion, events }
}

describe('a suite whose third member fails once, through the run shell', () => {
  it('runs members one to three again, with setup run again and the final teardown run once', async () => {
    const { config, lifecycle, log, calls } = threeMemberSuite({ retries: 1 })

    const { completion } = await runToEnd(config, lifecycle)

    expect(calls).toEqual(['one', 'two', 'three', 'one', 'two', 'three'])
    expect(log).toEqual(['setup', 'attempt-end', 'setup', 'teardown'])
    expect(completion.verdict).toBe('passed')
    expect(completion.handoff.tests.map((test) => test.outcome)).toEqual([
      'passed',
      'passed',
      'passed',
    ])
  })

  it('announces the retry for every member between the first attempt and the second', async () => {
    const { config, lifecycle } = threeMemberSuite({ retries: 1 })

    const { events } = await runToEnd(config, lifecycle)

    const types = events
      .filter((event) =>
        ['testStarted', 'testFinished', 'testRetryScheduled'].includes(event.type),
      )
      .map((event) => event.type)
    expect(types).toEqual([
      'testStarted',
      'testFinished',
      'testStarted',
      'testFinished',
      'testStarted',
      'testFinished',
      'testRetryScheduled',
      'testRetryScheduled',
      'testRetryScheduled',
      'testStarted',
      'testFinished',
      'testStarted',
      'testFinished',
      'testStarted',
      'testFinished',
    ])
    const retries = events
      .filter((event) => event.type === 'testRetryScheduled')
      .map((event) => event.payload as { testIndex: number; attempt: number; maxAttempts: number })
    expect(retries.map((payload) => payload.testIndex)).toEqual([0, 1, 2])
    for (const payload of retries) {
      expect(payload.attempt).toBe(1)
      expect(payload.maxAttempts).toBe(2)
    }
  })

  it('ends the run failed with setup and teardown once when the suite has no retries', async () => {
    const { config, lifecycle, log, calls } = threeMemberSuite({ retries: 0 })

    const { completion } = await runToEnd(config, lifecycle)

    expect(calls).toEqual(['one', 'two', 'three'])
    expect(completion.verdict).toBe('failed')
    expect(log).toEqual(['setup', 'teardown'])
  })
})
