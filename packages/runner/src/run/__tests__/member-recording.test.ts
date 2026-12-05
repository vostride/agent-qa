import { afterEach, expect, test, vi } from 'vitest'
import type { RecordingEntry, StepEvidence, SubActionRecordedPayload, VideoMode } from '@vostride/agent-qa-schema'
import { executeStep } from '../../loop/index.js'
import { createRunEventBus } from '../bus.js'
import { createMemberEventSink } from '../event-sink.js'
import { runMemberTest, type AttemptStart, type MemberRunConfig, type MemberTest } from '../member-runner.js'
import { createCtrlSession } from '@vostride/agent-qa-ctrl'
import {
  fakeModel,
  makeAdapter,
  makePlanner,
  withCtrlSession,
} from '../../loop/__tests__/loop-harness.js'

const ref = { id: `recording:${'a'.repeat(64)}` as const, sha: 'a'.repeat(64) }
const present: RecordingEntry = { state: 'present', ref, byteLength: 42, contentType: 'video/webm' }
const absent = (reason: 'failed' | 'unsupported' | 'not-captured'): RecordingEntry => ({ state: 'absent', reason })

function fixture() {
  const order: string[] = []
  const children: SubActionRecordedPayload[] = []
  const bus = createRunEventBus({ runId: 'synthetic-recording-run' })
  bus.subscribe(1, event => {
    if (event.type === 'subActionRecorded') children.push(event.payload as SubActionRecordedPayload)
  })
  const start = vi.fn(async () => { order.push('start'); return {} as { zeroMs?: number } })
  const stop = vi.fn(async () => {
    order.push('stop')
    return { stagingPath: 'staging.webm', contentType: 'video/webm' as const }
  })
  const persist = vi.fn((path: string) => { order.push(`persist:${path}`); return { ref, byteLength: 42 } })
  const discard = vi.fn((path: string) => { order.push(`discard:${path}`) })
  const adapter = { ...makeAdapter(), recording: { start, stop } }
  const config: MemberRunConfig = withCtrlSession({
    adapter, planner: makePlanner(), plannerModel: fakeModel, verifierModel: fakeModel,
    sink: createMemberEventSink({ bus,
      mask: text => text, testIndex: 0 }),
    testIndex: 0, abortSignal: new AbortController().signal,
    video: 'always',
    evidenceArtifacts: { persistDecisionScreenshot: () => ({ id: `decision-screenshot:${ref.sha}`, sha: ref.sha }),
      getBlob: () => undefined, persistRecording: persist, discardRecording: discard },
    executeStep: async instruction => {
      order.push('step')
      return { name: instruction, status: 'passed', duration: 0 }
    },
  })
  const member: MemberTest = { testId: 'synthetic-recording-member', name: 'Recording', filePath: 'synthetic.yaml', steps: ['Run'] }
  return { config, member, adapter, start, stop, persist, discard, order, children }
}

afterEach(() => vi.restoreAllMocks())

test('only the stopped video reaches the store, also for a test with no steps', async () => {
  for (const steps of [['Run'], []]) {
    const f = fixture()
    f.member.steps = steps
    expect((await runMemberTest(f.member, f.config)).recording).toEqual(present)
    expect(f.order).toEqual(['start', ...(steps.length ? ['step'] : []), 'stop', 'persist:staging.webm'])
    expect(f.discard).not.toHaveBeenCalled()
  }
})

test('starts no recording when no video mode is given or the mode is never', async () => {
  for (const video of [undefined, 'never'] as const) {
    const f = fixture()
    f.config.video = video
    expect((await runMemberTest(f.member, f.config)).recording).toEqual(absent('not-captured'))
    expect(f.start).not.toHaveBeenCalled()
    expect(f.stop).not.toHaveBeenCalled()
  }
})

test('an adapter that cannot record gives an unsupported video entry', async () => {
  const f = fixture()
  f.config.adapter = makeAdapter()
  f.config.session = createCtrlSession(f.config.adapter)
  expect((await runMemberTest(f.member, f.config)).recording).toEqual(absent('unsupported'))
})

const failures = [
  'start throws', 'stop throws', 'stop returns nothing', 'persist throws', 'no persist verb',
] as const
for (const arm of failures) {
  test(`when ${arm}, the video entry is failed and a known staged file is discarded`, async () => {
    const f = fixture()
    if (arm === 'start throws') f.start.mockRejectedValue(new Error('start'))
    if (arm === 'stop throws') f.stop.mockRejectedValue(new Error('stop'))
    if (arm === 'stop returns nothing') f.stop.mockResolvedValue(undefined as never)
    if (arm === 'persist throws') f.persist.mockImplementation(() => { throw new Error('empty or failed store') })
    if (arm === 'no persist verb') delete f.config.evidenceArtifacts!.persistRecording
    expect((await runMemberTest(f.member, f.config)).recording).toEqual(absent('failed'))
    if (arm === 'persist throws' || arm === 'no persist verb') expect(f.discard).toHaveBeenCalledExactlyOnceWith('staging.webm')
    else expect(f.persist).not.toHaveBeenCalled()
  })
}

const healedEvidence = { selfHeal: {} } as unknown as StepEvidence
const outcomes = ['passed', 'healed', 'failed', 'cancelled'] as const
const keeps: Record<VideoMode, Record<(typeof outcomes)[number], boolean>> = {
  always: { passed: true, healed: true, failed: true, cancelled: true },
  'on-failure': { passed: false, healed: true, failed: true, cancelled: true },
  never: { passed: false, healed: false, failed: false, cancelled: false },
}

for (const video of ['always', 'on-failure', 'never'] as const) {
  for (const outcome of outcomes) {
    const kept = keeps[video][outcome]
    test(`under ${video} a test that ends ${outcome} ${kept ? 'keeps' : 'keeps no'} video`, async () => {
      const f = fixture()
      f.config.video = video
      if (outcome === 'cancelled') f.config.abortSignal = AbortSignal.abort()
      else if (outcome === 'healed') {
        f.config.executeStep = async name => ({ name, status: 'healed', duration: 0, evidence: healedEvidence })
      } else f.config.executeStep = async name => ({ name, status: outcome, duration: 0 })
      const result = await runMemberTest(f.member, f.config)
      expect(result.status).toBe(outcome === 'healed' ? 'passed' : outcome)
      expect(result.recording).toEqual(kept ? present : absent('not-captured'))
      if (kept) expect(f.persist).toHaveBeenCalledExactlyOnceWith('staging.webm')
      else expect(f.persist).not.toHaveBeenCalled()
      if (video === 'never') expect(f.start).not.toHaveBeenCalled()
      else if (!kept) expect(f.discard).toHaveBeenCalledExactlyOnceWith('staging.webm')
    })
  }
}

const shaOf: Record<string, string> = {
  'first.webm': 'b'.repeat(64), 'second.webm': 'c'.repeat(64), 'third.webm': 'd'.repeat(64),
  'staging.webm': ref.sha,
}
const refAt = (path: string) => ({ id: `recording:${shaOf[path]}` as const, sha: shaOf[path] })
const presentAt = (path: string): RecordingEntry => ({ ...present, ref: refAt(path) })

function stagesEachAttempt(f: ReturnType<typeof fixture>, paths: string[]) {
  for (const path of paths) {
    f.stop.mockImplementationOnce(async () => {
      f.order.push('stop')
      return { stagingPath: path, contentType: 'video/webm' }
    })
  }
  f.persist.mockImplementation((path: string) => {
    f.order.push(`persist:${path}`)
    return { ref: refAt(path), byteLength: 42 }
  })
}

test('under always every attempt keeps its own video, one on each attempt', async () => {
  const f = fixture()
  f.config.retries = 2
  stagesEachAttempt(f, ['first.webm', 'second.webm', 'third.webm'])
  let attempt = 0
  f.config.executeStep = async name => ({ name, status: attempt++ < 2 ? 'failed' : 'passed', duration: 0 })
  const result = await runMemberTest(f.member, f.config)
  expect(result.retryCount).toBe(2)
  expect(result.earlierAttempts?.map(a => a.result?.recording))
    .toEqual([presentAt('first.webm'), presentAt('second.webm')])
  expect(result.recording).toEqual(presentAt('third.webm'))
  expect(f.discard).not.toHaveBeenCalled()
  expect(f.order).toEqual([
    'start', 'stop', 'persist:first.webm',
    'start', 'stop', 'persist:second.webm',
    'start', 'stop', 'persist:third.webm',
  ])
})

test('an attempt ends after its own video is settled', async () => {
  const f = fixture()
  f.config.retries = 1
  stagesEachAttempt(f, ['first.webm'])
  let attempt = 0
  f.config.executeStep = async name => ({ name, status: attempt++ === 0 ? 'failed' : 'passed', duration: 0 })
  f.config.beginAttempt = async n => { f.order.push(`begin:${n}`); return {} }
  f.config.endAttempt = async n => { f.order.push(`end:${n}`) }
  const result = await runMemberTest(f.member, f.config)
  expect(result.recording).toEqual(presentAt('staging.webm'))
  expect(result.retryCount).toBe(1)
  expect(f.order).toEqual([
    'begin:0', 'start', 'stop', 'persist:first.webm', 'end:0',
    'begin:1', 'start', 'stop', 'persist:staging.webm', 'end:1',
  ])
})

test('an attempt that throws before it completes discards its own video', async () => {
  const f = fixture()
  f.config.retries = 1
  f.config.sink = { ...f.config.sink, stepStarted: () => { throw new Error('sink failed') } }
  await expect(runMemberTest(f.member, f.config)).rejects.toThrow('sink failed')
  expect(f.persist).not.toHaveBeenCalled()
  expect(f.order).toEqual(['start', 'stop', 'discard:staging.webm'])
})

test('an attempt whose begin answers a failed result records no video', async () => {
  const f = fixture()
  f.config.retries = 1
  const failed = { name: 'Recording', filePath: 'synthetic.yaml', status: 'failed' as const, steps: [], duration: 0 }
  f.config.beginAttempt = async (n): Promise<AttemptStart> => n === 0 ? { failed } : {}
  const retried = await runMemberTest(f.member, f.config)
  expect(retried.recording).toEqual(present)
  expect(f.start).toHaveBeenCalledOnce()
  expect(f.order).toEqual(['start', 'step', 'stop', 'persist:staging.webm'])

  const last = fixture()
  last.config.beginAttempt = async () => ({ failed })
  const result = await runMemberTest(last.member, last.config)
  expect(result.status).toBe('failed')
  expect(result.recording).toEqual(absent('not-captured'))
  expect(last.start).not.toHaveBeenCalled()
})

test('a passed test that afterPass fails keeps its video under on-failure and is not run again', async () => {
  const f = fixture()
  f.config.video = 'on-failure'
  f.config.retries = 2
  f.config.afterPass = async result => ({ ...result, status: 'failed', failureSummary: 'after pass' })
  const result = await runMemberTest(f.member, f.config)
  expect(result.status).toBe('failed')
  expect(result.failureSummary).toBe('after pass')
  expect(result.retryCount).toBe(0)
  expect(result.recording).toEqual(present)
  expect(f.order).toEqual(['start', 'step', 'stop', 'persist:staging.webm'])
})

test('afterPass runs on the passed attempt only, and a pass it leaves alone keeps no video under on-failure', async () => {
  const f = fixture()
  f.config.video = 'on-failure'
  f.config.retries = 1
  let attempt = 0
  f.config.executeStep = async name => ({ name, status: attempt++ === 0 ? 'failed' : 'passed', duration: 0 })
  const afterPass = vi.fn<NonNullable<MemberRunConfig['afterPass']>>(async result => result)
  f.config.afterPass = afterPass
  const result = await runMemberTest(f.member, f.config)
  expect(result.status).toBe('passed')
  expect(result.retryCount).toBe(1)
  expect(afterPass).toHaveBeenCalledOnce()
  expect(result.recording).toEqual(absent('not-captured'))
})

test('a video lasts from the start clock to the stop call, and has no duration without one', async () => {
  const f = fixture()
  f.start.mockImplementation(async () => ({ zeroMs: 100 }))
  vi.spyOn(performance, 'now').mockReturnValue(125.6)
  f.stop.mockImplementation(async () => {
    vi.mocked(performance.now).mockReturnValue(999)
    return { stagingPath: 'staging.webm', contentType: 'video/webm' }
  })
  expect((await runMemberTest(f.member, f.config)).recording).toEqual({ ...present, durationMs: 26 })
  const noZero = fixture()
  expect((await runMemberTest(noZero.member, noZero.config)).recording).toEqual(present)
})

test('each attempt measures offsets from its own start, and no recording clock gives none', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
  const f = fixture()
  f.config.retries = 1
  f.member.steps = ['Click Log in', 'Click Log in again']
  f.start.mockImplementationOnce(async () => {
    clock.mockReturnValue(125)
    return { zeroMs: 100 }
  }).mockImplementationOnce(async () => {
    clock.mockReturnValue(1050)
    return { zeroMs: 1000 }
  })
  let executed = 0
  f.config.executeStep = async (...args) => {
    const result = await executeStep(...args)
    return executed++ === 0 ? { ...result, status: 'failed' } : result
  }
  const result = await runMemberTest(f.member, f.config)
  expect(result.retryCount).toBe(1)
  expect(result.status).toBe('passed')
  expect(result.recording).toEqual({ ...present, durationMs: 50 })
  expect(f.children.map(child => [child.stepIndex, child.recordingOffsetMs]))
    .toEqual([[0, 25], [0, 50], [1, 50]])
  expect(f.persist).toHaveBeenCalledTimes(2)
  expect(f.discard).not.toHaveBeenCalled()
  expect(f.start).toHaveBeenCalledTimes(2)
  expect(f.stop).toHaveBeenCalledTimes(2)

  for (const arm of ['android-no-zero', 'never', 'unsupported', 'failed-start'] as const) {
    const missing = fixture()
    missing.config.executeStep = executeStep
    if (arm === 'android-no-zero') missing.config.adapter = { ...missing.adapter, platform: 'android' }
    if (arm === 'never') missing.config.video = 'never'
    if (arm === 'unsupported') missing.config.adapter = makeAdapter()
    if (arm === 'failed-start') missing.start.mockRejectedValue(new Error('start failed'))
    missing.config.session = createCtrlSession(missing.config.adapter)
    const result = await runMemberTest(missing.member, missing.config)
    expect(result.status).toBe('passed')
    expect(result.recording).toEqual(arm === 'android-no-zero' ? present
      : absent(arm === 'never' ? 'not-captured' : arm === 'unsupported' ? 'unsupported' : 'failed'))
    expect(missing.children).toHaveLength(1)
    expect(missing.children[0]).not.toHaveProperty('recordingOffsetMs')
  }
})

test('a recording failure leaves the verdict, steps and failure summary as without video', async () => {
  const run = async (arm: string) => {
    const f = fixture()
    f.config.executeStep = async name => ({ name, status: 'failed', duration: 0, error: 'original failure' })
    if (arm === 'control') f.config.video = 'never'
    if (arm === 'start') f.start.mockRejectedValue(new Error('start'))
    if (arm === 'stop') f.stop.mockRejectedValue(new Error('stop'))
    if (arm === 'undefined') f.stop.mockResolvedValue(undefined as never)
    if (arm === 'persist') f.persist.mockImplementation(() => { throw new Error('persist') })
    if (arm === 'missing') f.config.evidenceArtifacts = undefined
    if (arm === 'discard') {
      delete f.config.evidenceArtifacts!.persistRecording
      f.discard.mockImplementation(() => { throw new Error('discard') })
    }
    const result = await runMemberTest(f.member, f.config)
    expect(result.recording).toEqual(absent(arm === 'control' ? 'not-captured' : 'failed'))
    return { status: result.status, steps: result.steps, failureSummary: result.failureSummary }
  }
  const control = await run('control')
  for (const arm of ['start', 'stop', 'undefined', 'persist', 'missing', 'discard']) expect(await run(arm)).toEqual(control)
})

test("under on-failure a test that fails its first attempt and passes its second keeps the first attempt's own video only", async () => {
  const f = fixture()
  f.config.video = 'on-failure'
  f.config.retries = 1
  stagesEachAttempt(f, ['first.webm'])
  let attempt = 0
  f.config.executeStep = async name => ({ name, status: attempt++ === 0 ? 'failed' : 'passed', duration: 0 })
  const result = await runMemberTest(f.member, f.config)
  expect(result.status).toBe('passed')
  expect(result.retryCount).toBe(1)
  expect(result.earlierAttempts?.[0].result?.recording).toEqual(presentAt('first.webm'))
  expect(result.recording).toEqual(absent('not-captured'))
  expect(f.order)
    .toEqual(['start', 'stop', 'persist:first.webm', 'start', 'stop', 'discard:staging.webm'])
})

test('under on-failure a test that fails every attempt keeps every attempt its own video', async () => {
  const f = fixture()
  f.config.video = 'on-failure'
  f.config.retries = 1
  stagesEachAttempt(f, ['first.webm', 'second.webm'])
  f.config.executeStep = async name => ({ name, status: 'failed', duration: 0 })
  const result = await runMemberTest(f.member, f.config)
  expect(result.status).toBe('failed')
  expect(result.earlierAttempts?.[0].result?.recording).toEqual(presentAt('first.webm'))
  expect(result.recording).toEqual(presentAt('second.webm'))
  expect(f.discard).not.toHaveBeenCalled()
})

test('under never no attempt records its own video', async () => {
  const f = fixture()
  f.config.video = 'never'
  f.config.retries = 1
  let attempt = 0
  f.config.executeStep = async name => ({ name, status: attempt++ === 0 ? 'failed' : 'passed', duration: 0 })
  const result = await runMemberTest(f.member, f.config)
  expect(result.retryCount).toBe(1)
  expect(result.earlierAttempts?.[0].result?.recording).toEqual(absent('not-captured'))
  expect(result.recording).toEqual(absent('not-captured'))
  expect(f.start).not.toHaveBeenCalled()
})
