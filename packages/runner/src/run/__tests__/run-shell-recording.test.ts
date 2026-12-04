import { describe, expect, test } from 'vitest'
import type {
  RecordingEntry, RecordingRef, RunEventEnvelope, RunWarningPayload, TestFinishedPayload,
} from '@vostride/agent-qa-schema'
import { startRun, type RunConfig } from '../shell.js'
import type { EvidenceArtifactStorePort } from '../../loop/ports.js'
import type { RunMemberDescriptor } from '../ports.js'
import type { TestResult } from '../../result.js'
import { SecretRedactor, SecretStore } from '@vostride/agent-qa-ctrl'

const recording: RecordingEntry = {
  state: 'present', contentType: 'video/webm', byteLength: 123, durationMs: 56,
  ref: { id: `recording:${'a'.repeat(64)}`, sha: 'a'.repeat(64) },
}

async function run(failFast = false) {
  const events: RunEventEnvelope[] = []
  const executed: string[] = []
  const config: RunConfig = {
    runId: 'synthetic-recording-shell' as RunConfig['runId'],
    scope: { tier: 'suite', key: 'synthetic' }, executionContext: 'local-headless',
    buildOrdinal: 1, configDigests: { suiteConfigDigest: 'suite', testConfigDigest: 'test' },
    secretRedactor: new SecretRedactor(new SecretStore({ SYNTHETIC_KEY: 'synthetic-secret' })),
    members: ['first', 'second'].map(testId => ({ testId, name: testId, filePath: 'synthetic.yaml',
      ...(failFast ? { failFastGroup: 'group' } : {}) })),
    executor: async member => {
      executed.push(member.testId)
      return { name: member.name, filePath: 'synthetic.yaml', duration: 5,
        status: failFast ? 'failed' : 'passed',
        steps: [{ name: 'step', status: failFast ? 'failed' : 'passed', duration: 1 }],
        failureSummary: 'synthetic-secret',
        ...(member.testId === 'first' ? { recording } : {}),
      }
    },
  }
  const session = startRun(config)
  session.subscribe(1, event => events.push(event))
  await session.done
  const terminals = events.filter(event => event.type === 'testFinished')
    .map(event => event.payload as TestFinishedPayload)
  return { terminals, executed }
}

test('REC-SHELL-TESTFINISHED-CARRIES: recording survives the real bus mask walk and history stays absent', async () => {
  const { terminals } = await run()
  expect(terminals).toHaveLength(2)
  expect(terminals[0].recording).toEqual(recording)
  expect(terminals[0].failureSummary).toBe('[secret:SYNTHETIC_KEY]')
  expect(terminals[1]).not.toHaveProperty('recording')
})

test('REC-SHELL-SKIP-NOT-CAPTURED: group fail-fast publishes an explicit absence without execution', async () => {
  const { terminals, executed } = await run(true)
  expect(terminals[1].recording).toEqual({ state: 'absent', reason: 'not-captured' })
  expect(terminals[1].outcome).toBe('skipped')
  expect(executed).toEqual(['first'])
})

describe('a suite that starts again', () => {
  const shaOf = (letter: string) => letter.repeat(64)
  const present = (letter: string): RecordingEntry => ({
    state: 'present', contentType: 'video/webm', byteLength: 10,
    ref: { id: `recording:${shaOf(letter)}`, sha: shaOf(letter) },
  })

  type Answer = { status: 'passed' | 'failed'; recording?: RecordingEntry }
  interface Group { name: string; ids: readonly string[]; retries: number }

  // Each member answers its scripted runs in turn; the last one repeats.
  async function runGroups(options: {
    groups: readonly Group[]
    script: Record<string, readonly Answer[]>
    store?: 'removes' | 'none' | 'throws'
  }) {
    const log: string[] = []
    const removed: RecordingRef[] = []
    const events: RunEventEnvelope[] = []
    const seen = new Map<string, number>()
    const members: RunMemberDescriptor[] = options.groups.flatMap(group => group.ids.map(id => ({
      testId: id, name: id, filePath: `${id}.yaml`,
      failFastGroup: group.name, exclusiveLane: `${group.name}-lane`,
    })))
    const store: EvidenceArtifactStorePort = {
      persistDecisionScreenshot: () => ({ id: `decision-screenshot:${shaOf('0')}`, sha: shaOf('0') }),
      getBlob: () => undefined,
      ...(options.store === 'none' ? {} : {
        removeRecording(ref: RecordingRef) {
          log.push(`remove ${ref.sha.slice(0, 1)}`)
          if (options.store === 'throws') throw new Error('disk refused synthetic-secret')
          removed.push(ref)
        },
      }),
    }
    const config: RunConfig = {
      runId: 'synthetic-suite-recording' as RunConfig['runId'],
      scope: { tier: 'suite', key: 'synthetic' }, executionContext: 'local-headless',
      buildOrdinal: 1, configDigests: { suiteConfigDigest: 'suite', testConfigDigest: 'test' },
      secretRedactor: new SecretRedactor(new SecretStore({ SYNTHETIC_KEY: 'synthetic-secret' })),
      members,
      ports: { evidenceArtifacts: store },
      groupAttempts: {
        retriesFor: group => options.groups.find(candidate => candidate.name === group)?.retries ?? 0,
        async restart(group, next) {
          log.push(`restart ${group} ${next.attempt}`)
        },
      },
      executor: async member => {
        const count = seen.get(member.testId) ?? 0
        seen.set(member.testId, count + 1)
        log.push(`run ${member.testId}`)
        const answers = options.script[member.testId] ?? [{ status: 'passed' }]
        const answer = answers[Math.min(count, answers.length - 1)]
        const result: TestResult = {
          name: member.name, filePath: `${member.testId}.yaml`, duration: 1, status: answer.status,
          steps: [{ name: 'step', status: answer.status, duration: 1 }],
          ...(answer.status === 'failed' ? { failureSummary: 'step failed' } : {}),
          ...(answer.recording !== undefined ? { recording: answer.recording } : {}),
        }
        return result
      },
    }
    const session = startRun(config)
    session.subscribe(1, event => events.push(event))
    await session.done
    const warnings = events.filter(event => event.type === 'runWarning')
      .map(event => event.payload as RunWarningPayload)
    return { log, removed, warnings }
  }

  test('removes each abandoned recording after the restart and before any member runs again', async () => {
    const { log, removed } = await runGroups({
      groups: [{ name: 'suite', ids: ['a', 'b', 'c'], retries: 1 }],
      script: {
        a: [{ status: 'passed', recording: present('a') }, { status: 'passed', recording: present('d') }],
        b: [{ status: 'passed', recording: present('b') }, { status: 'passed', recording: present('e') }],
        c: [{ status: 'failed', recording: present('c') }, { status: 'passed', recording: present('f') }],
      },
    })
    expect(log).toEqual([
      'run a', 'run b', 'run c', 'restart suite 1',
      'remove a', 'remove b', 'remove c',
      'run a', 'run b', 'run c',
    ])
    expect(removed).toEqual(['a', 'b', 'c'].map(letter => ({
      id: `recording:${shaOf(letter)}`, sha: shaOf(letter),
    })))
  })

  test('removes nothing for an abandoned member that had no recording or an absent one', async () => {
    const { removed } = await runGroups({
      groups: [{ name: 'suite', ids: ['a', 'b', 'c'], retries: 1 }],
      script: {
        a: [{ status: 'passed' }],
        b: [{ status: 'passed', recording: { state: 'absent', reason: 'not-captured' } }],
        c: [{ status: 'failed', recording: present('c') }, { status: 'passed' }],
      },
    })
    expect(removed.map(ref => ref.sha)).toEqual([shaOf('c')])
  })

  test('keeps a recording that a finished member of another suite also names', async () => {
    const { removed } = await runGroups({
      groups: [
        { name: 'first', ids: ['x', 'y'], retries: 1 },
        { name: 'second', ids: ['p', 'q'], retries: 1 },
      ],
      script: {
        x: [{ status: 'passed', recording: present('s') }],
        p: [{ status: 'passed', recording: present('s') }],
        q: [{ status: 'failed', recording: present('t') }, { status: 'passed' }],
      },
    })
    expect(removed.map(ref => ref.sha)).toEqual([shaOf('t')])
  })

  test('removes a recording two abandoned members share once', async () => {
    const { removed } = await runGroups({
      groups: [{ name: 'suite', ids: ['a', 'b', 'c'], retries: 1 }],
      script: {
        a: [{ status: 'passed', recording: present('s') }],
        b: [{ status: 'passed', recording: present('s') }],
        c: [{ status: 'failed' }, { status: 'passed' }],
      },
    })
    expect(removed.map(ref => ref.sha)).toEqual([shaOf('s')])
  })

  test('runs the suite again unchanged when the store has no removal', async () => {
    const { log, warnings } = await runGroups({
      groups: [{ name: 'suite', ids: ['a', 'b'], retries: 1 }],
      script: { b: [{ status: 'failed', recording: present('b') }, { status: 'passed' }] },
      store: 'none',
    })
    expect(log).toEqual(['run a', 'run b', 'restart suite 1', 'run a', 'run b'])
    expect(warnings).toEqual([])
  })

  test('warns once, masked, and still runs the suite again when a removal throws', async () => {
    const { log, warnings } = await runGroups({
      groups: [{ name: 'suite', ids: ['a', 'b'], retries: 1 }],
      script: { b: [{ status: 'failed', recording: present('b') }, { status: 'passed' }] },
      store: 'throws',
    })
    expect(log).toEqual(['run a', 'run b', 'restart suite 1', 'remove b', 'run a', 'run b'])
    expect(warnings).toEqual([
      { code: 'recording-remove-failed', message: 'disk refused [secret:SYNTHETIC_KEY]' },
    ])
  })

  test('removes nothing when a suite does not start again', async () => {
    const passing = await runGroups({
      groups: [{ name: 'suite', ids: ['a', 'b'], retries: 1 }],
      script: { a: [{ status: 'passed', recording: present('a') }] },
    })
    const spent = await runGroups({
      groups: [{ name: 'suite', ids: ['a', 'b'], retries: 0 }],
      script: {
        a: [{ status: 'passed', recording: present('a') }],
        b: [{ status: 'failed', recording: present('b') }],
      },
    })
    expect(passing.removed).toEqual([])
    expect(spent.removed).toEqual([])
    expect(spent.log).not.toContain('restart suite 1')
  })
})
