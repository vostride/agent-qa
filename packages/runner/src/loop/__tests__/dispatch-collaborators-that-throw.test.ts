import { describe, expect, it } from 'vitest'
import type { Action, PlatformAdapter, RecordingCapability } from '@vostride/agent-qa-ctrl/adapter'
import { SecretRedactor, SecretStore } from '@vostride/agent-qa-ctrl'
import { executeStep } from '../index.js'
import type { WorkingMemoryPort } from '../ports.js'
import {
  makeActionPlan,
  makeAdapter,
  makePlanner,
  makeStepContext,
  makeVerifier,
  makeLoopPorts,
  type LoopTestPorts,
} from './loop-harness.js'

const API_KEY = 'sk-live-4f3e2d1c'
const MASKED_KEY = '[secret:API_KEY]'

function recordingAdapter(recording?: RecordingCapability): {
  adapter: PlatformAdapter
  executed: Action[]
} {
  const executed: Action[] = []
  const adapter: PlatformAdapter = {
    ...makeAdapter(),
    ...(recording !== undefined ? { recording } : {}),
    async execute(action: Action) {
      executed.push(action)
      return { success: true, coordinates: { x: 40, y: 50 } }
    },
  }
  return { adapter, executed }
}

function recordingWith(
  beginAnnotation: RecordingCapability['beginAnnotation'],
): RecordingCapability {
  return { start: async () => ({}), stop: async () => undefined, beginAnnotation }
}

function run(
  action: Record<string, unknown> & { type: string },
  options: {
    stepComplete?: boolean
    recording?: RecordingCapability
    ports?: Partial<LoopTestPorts>
  } = {},
) {
  const { adapter, executed } = recordingAdapter(options.recording)
  const secretStore = new SecretStore({ API_KEY })
  const pending = executeStep(
    'Do the one thing',
    makeLoopPorts({
      adapter,
      planner: makePlanner([
        makeActionPlan({ action, stepComplete: options.stepComplete ?? false }),
      ]),
      verifier: makeVerifier(),
      plannerConfig: { maxActions: 1, maxPlanningTurns: 2, previousStepCount: 0 },
      secretStore,
      secretRedactor: new SecretRedactor(secretStore),
      ...options.ports,
    }),
    makeStepContext(),
  )
  return { pending, executed }
}

const thrower = (message: string) => (): never => {
  throw new Error(message)
}

describe('a collaborator that throws inside the send becomes a failed action', () => {
  it('a variable sink that throws fails the action, its message masked', async () => {
    const { pending, executed } = run(
      { type: 'setVariable', name: 'ORDER', value: '1042' },
      { ports: { onSetVariable: thrower(`vault rejected ${API_KEY}`) } },
    )
    const result = await pending

    expect(result.evidence?.subActions[0]?.result).toEqual({
      success: false,
      error: `vault rejected ${MASKED_KEY}`,
    })
    expect(executed).toEqual([])
  })

  it('an upload-path resolver that throws fails the action, its message masked', async () => {
    const { pending, executed } = run(
      { type: 'fileUpload', ref: 'e2', files: ['fixture.txt'] },
      { ports: { resolveUploadPath: thrower(`no file under ${API_KEY}`) } },
    )
    const result = await pending

    expect(result.evidence?.subActions[0]?.result).toEqual({
      success: false,
      error: `no file under ${MASKED_KEY}`,
    })
    expect(executed).toEqual([])
  })
})

describe('an annotation callback that throws does not stop the action', () => {
  it('a begin that throws still executes the action and records no interval', async () => {
    const { pending, executed } = run(
      { type: 'click', ref: 'e2' },
      { stepComplete: true, recording: recordingWith(thrower('recorder is gone')) },
    )
    const result = await pending

    expect(executed).toEqual([{ type: 'click', ref: 'e2' }])
    expect(result.status).toBe('passed')
    const recorded = result.evidence?.subActions[0]?.result
    expect(recorded?.success).toBe(true)
    expect(recorded?.annotation?.recording).toBeUndefined()
  })

  it('a finish that throws keeps the adapter result and records no interval', async () => {
    const { pending, executed } = run(
      { type: 'click', ref: 'e2' },
      { stepComplete: true, recording: recordingWith(() => thrower('scene changed')) },
    )
    const result = await pending

    expect(executed).toEqual([{ type: 'click', ref: 'e2' }])
    expect(result.status).toBe('passed')
    const recorded = result.evidence?.subActions[0]?.result
    expect(recorded?.success).toBe(true)
    expect(recorded?.annotation?.recording).toBeUndefined()
  })
})

describe('a collaborator that throws outside the send escapes the step', () => {
  const throwingStore = {
    save: async () => {
      throw new Error('store refused the save')
    },
    load: async () => {
      throw new Error('store refused the load')
    },
  }

  it('a store that throws on save escapes the step', async () => {
    const { pending } = run(
      { type: 'storageState', op: 'save', name: 'authed' },
      { ports: { storageState: throwingStore } },
    )
    await expect(pending).rejects.toThrow('store refused the save')
  })

  it('a store that throws on load escapes the step', async () => {
    const { pending } = run(
      { type: 'storageState', op: 'restore', name: 'authed' },
      { ports: { storageState: throwingStore } },
    )
    await expect(pending).rejects.toThrow('store refused the load')
  })

  it('a working memory that throws on capture escapes the step', async () => {
    const workingMemory: WorkingMemoryPort = {
      capture: thrower('memory is closed'),
      entries: () => [],
      dispose: () => {},
    }
    const { pending } = run({ type: 'uniqueValue', prefix: 'user_' }, { ports: { workingMemory } })
    await expect(pending).rejects.toThrow('memory is closed')
  })

  it('a unique-value generator that throws escapes the step', async () => {
    const { pending } = run(
      { type: 'uniqueValue', prefix: 'user_' },
      { ports: { uniqueValueGenerator: thrower('no entropy') } },
    )
    await expect(pending).rejects.toThrow('no entropy')
  })
})
