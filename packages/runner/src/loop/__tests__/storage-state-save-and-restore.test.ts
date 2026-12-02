import { describe, expect, it } from 'vitest'
import type { Action, ActionResult, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import type { StorageStatePort } from '@vostride/agent-qa-ctrl'
import { executeStep } from '../index.js'
import {
  makeActionPlan,
  makeAdapter,
  makePlanner,
  makeStepContext,
  makeVerifier,
  makeLoopPorts,
} from './loop-harness.js'

const MARKER = 'blob-marker-7c1d'
const BLOB = { cookies: [{ name: 'session', value: MARKER }] }
const UNAVAILABLE =
  'storageState persistence unavailable: no storage-state store is bound to this run.'
const notFound = (name: string) =>
  `storageState "${name}" not found under the run's .agent-qa/storage-states directory.`

function recordingStore(known: string): StorageStatePort & { saves: [string, unknown][] } {
  const saves: [string, unknown][] = []
  return {
    saves,
    async save(name, state) {
      saves.push([name, state])
      return { name, fingerprint: `fp-${name}` }
    },
    async load(name) {
      return name === known ? BLOB : undefined
    },
  }
}

async function run(
  action: { type: 'storageState'; op: 'save' | 'restore'; name: string },
  options: { store?: StorageStatePort; executeResult?: ActionResult } = {},
) {
  const executed: Action[] = []
  const adapter: PlatformAdapter = {
    ...makeAdapter(),
    async execute(sent: Action) {
      executed.push(sent)
      return options.executeResult ?? { success: true }
    },
  }
  const result = await executeStep(
    'Keep the session',
    makeLoopPorts({
      adapter,
      planner: makePlanner([makeActionPlan({ action, stepComplete: true })]),
      verifier: makeVerifier(),
      plannerConfig: { maxActions: 1, maxPlanningTurns: 2, previousStepCount: 0 },
      ...(options.store !== undefined ? { storageState: options.store } : {}),
    }),
    makeStepContext(),
  )
  return { executed, result, sub: result.evidence?.subActions[0] }
}

describe('a storage-state action', () => {
  it('a save with no store reads the adapter once, then fails as unavailable', async () => {
    const save = { type: 'storageState', op: 'save', name: 'authed' } as const
    const { executed, sub } = await run(save, {
      executeResult: { success: true, data: BLOB },
    })

    expect(executed).toEqual([save])
    expect(sub?.result).toEqual({ success: false, error: UNAVAILABLE })
  })

  it('a save hands the read to the store and records only the name and fingerprint', async () => {
    const store = recordingStore('authed')
    const save = { type: 'storageState', op: 'save', name: 'authed' } as const
    const { executed, result, sub } = await run(save, {
      store,
      executeResult: { success: true, data: BLOB },
    })

    expect(executed).toEqual([save])
    expect(store.saves).toEqual([['authed', BLOB]])
    expect(sub?.result).toEqual({
      success: true,
      metadata: { storageState: { name: 'authed', fingerprint: 'fp-authed' } },
    })
    expect(sub?.plannedAction).toEqual(save)
    expect(JSON.stringify(result.evidence)).not.toContain(MARKER)
  })

  it('a save whose adapter read fails records that failure and never calls the store', async () => {
    const store = recordingStore('authed')
    const { sub } = await run(
      { type: 'storageState', op: 'save', name: 'authed' },
      { store, executeResult: { success: false, error: 'the context is closed' } },
    )

    expect(sub?.result).toEqual({ success: false, error: 'the context is closed' })
    expect(store.saves).toEqual([])
  })

  it('a restore with no store sends nothing and fails as unavailable', async () => {
    const { executed, sub } = await run({ type: 'storageState', op: 'restore', name: 'authed' })

    expect(executed).toEqual([])
    expect(sub?.result).toEqual({ success: false, error: UNAVAILABLE })
  })

  it('a restore of a name the store lacks sends nothing and fails as not found', async () => {
    const { executed, sub } = await run(
      { type: 'storageState', op: 'restore', name: 'guest' },
      { store: recordingStore('authed') },
    )

    expect(executed).toEqual([])
    expect(sub?.result).toEqual({ success: false, error: notFound('guest') })
  })

  it('a restore sends the blob on the executed action and records only the name', async () => {
    const restore = { type: 'storageState', op: 'restore', name: 'authed' } as const
    const { executed, result, sub } = await run(restore, { store: recordingStore('authed') })

    expect(executed).toEqual([{ ...restore, state: BLOB }])
    expect(sub?.plannedAction).toEqual(restore)
    expect(sub?.result).toEqual({ success: true, metadata: { storageState: { name: 'authed' } } })
    expect(JSON.stringify(result.evidence)).not.toContain(MARKER)
  })

  it("a restore the adapter fails records the adapter's error without its metadata", async () => {
    const { executed, sub } = await run(
      { type: 'storageState', op: 'restore', name: 'authed' },
      {
        store: recordingStore('authed'),
        executeResult: {
          success: false,
          error: 'the cookies were rejected',
          metadata: { browser: 'chromium' },
        },
      },
    )

    expect(executed).toHaveLength(1)
    expect(sub?.result).toEqual({ success: false, error: 'the cookies were rejected' })
  })
})
