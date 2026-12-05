import { describe, expect, test, vi } from 'vitest'
import type {
  RecordingEntry, RunEventEnvelope, TestFinishedPayload, VideoMode,
} from '@vostride/agent-qa-schema'
import { startRun, type RunConfig } from '../shell.js'
import { assemblePerTestOutcome } from '../handoff-assembly.js'
import { runMemberTest } from '../member-runner.js'
import type { EvidenceArtifactStorePort } from '../../loop/ports.js'
import type { TestResult } from '../../result.js'
import { SecretRedactor, SecretStore } from '@vostride/agent-qa-ctrl'
import { fakeModel, makeAdapter, makePlanner, withCtrlSession } from '../../loop/__tests__/loop-harness.js'

// The assembly runs unchanged; the cells read the result the shell handed it for each member.
vi.mock(import('../handoff-assembly.js'), async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, assemblePerTestOutcome: vi.fn(actual.assemblePerTestOutcome) }
})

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
  // A 64-character hex sha per staged video, so every saved video is its own file.
  const shaOf = (path: string): string => {
    const hex = [...path].map(char => char.charCodeAt(0).toString(16)).join('')
    return hex.padStart(64, '0').slice(-64)
  }

  // Every member runs through the member runner, which settles its own video under the mode;
  // a member answers its scripted statuses in turn, and the last one repeats.
  async function runSuite(video: VideoMode, script: Record<string, readonly ('passed' | 'failed')[]>) {
    const persisted: string[] = []
    const discarded: string[] = []
    const runs = new Map<string, number>()
    const evidenceArtifacts: EvidenceArtifactStorePort = {
      persistDecisionScreenshot: () => ({ id: `decision-screenshot:${'0'.repeat(64)}`, sha: '0'.repeat(64) }),
      getBlob: () => undefined,
      persistRecording(path) {
        persisted.push(path)
        return { ref: { id: `recording:${shaOf(path)}`, sha: shaOf(path) }, byteLength: 10 }
      },
      discardRecording(path) {
        discarded.push(path)
      },
    }
    const config: RunConfig = {
      runId: 'synthetic-suite-recording' as RunConfig['runId'],
      scope: { tier: 'suite', key: 'synthetic' }, executionContext: 'local-headless',
      buildOrdinal: 1, configDigests: { suiteConfigDigest: 'suite', testConfigDigest: 'test' },
      members: ['a', 'b', 'c'].map(id => ({
        testId: id, name: id, filePath: `${id}.yaml`, failFastGroup: 'suite', exclusiveLane: 'suite-lane',
      })),
      ports: { evidenceArtifacts },
      groupAttempts: { retriesFor: () => 1, async restart() {} },
      executor: async (member, ctx) => {
        const run = (runs.get(member.testId) ?? 0) + 1
        runs.set(member.testId, run)
        const statuses = script[member.testId] ?? ['passed']
        const status = statuses[Math.min(run, statuses.length) - 1]
        const stagingPath = `${member.testId}-${run}.webm`
        const adapter = {
          ...makeAdapter(),
          recording: {
            start: async () => ({}),
            stop: async () => ({ stagingPath, contentType: 'video/webm' as const }),
          },
        }
        return runMemberTest(
          { testId: member.testId, name: member.name, filePath: `${member.testId}.yaml`, steps: ['Run'] },
          withCtrlSession({
            adapter, planner: makePlanner(), plannerModel: fakeModel, verifierModel: fakeModel,
            sink: ctx.events, testIndex: ctx.testIndex, abortSignal: ctx.abortSignal, video,
            evidenceArtifacts: ctx.evidenceArtifacts,
            executeStep: async name => ({ name, status, duration: 0 }),
          }),
        )
      },
    }
    vi.mocked(assemblePerTestOutcome).mockClear()
    await startRun(config).done
    const results = new Map<string, TestResult>(
      vi.mocked(assemblePerTestOutcome).mock.calls.map(([member, result]) => [member.testId, result]),
    )
    return { persisted, discarded, results }
  }

  const kept = (path: string): RecordingEntry => ({
    state: 'present', contentType: 'video/webm', byteLength: 10,
    ref: { id: `recording:${shaOf(path)}`, sha: shaOf(path) },
  })
  const dropped: RecordingEntry = { state: 'absent', reason: 'not-captured' }

  test('under always it keeps the videos of the attempt it leaves, one on each member\'s entry', async () => {
    const { persisted, discarded, results } = await runSuite('always', { c: ['failed', 'passed'] })

    expect(persisted).toEqual(['a-1', 'b-1', 'c-1', 'a-2', 'b-2', 'c-2'].map(run => `${run}.webm`))
    expect(discarded).toEqual([])
    for (const id of ['a', 'b', 'c']) {
      const result = results.get(id)
      expect(result?.recording).toEqual(kept(`${id}-2.webm`))
      expect(result?.earlierAttempts?.map(entry => [entry.attempt, entry.result?.recording])).toEqual([
        [0, kept(`${id}-1.webm`)],
      ])
    }
  })

  test('under on-failure it keeps the videos of the attempt it leaves only for the run that failed', async () => {
    const { persisted, results } = await runSuite('on-failure', { c: ['failed', 'passed'] })

    expect(persisted).toEqual(['c-1.webm'])
    expect(results.get('c')?.earlierAttempts).toEqual([
      expect.objectContaining({ attempt: 0, outcome: 'failed', result: expect.objectContaining({ recording: kept('c-1.webm') }) }),
    ])
    for (const id of ['a', 'b', 'c']) expect(results.get(id)?.recording).toEqual(dropped)
    for (const id of ['a', 'b']) {
      expect(results.get(id)?.earlierAttempts?.[0].result?.recording).toEqual(dropped)
    }
  })
})
