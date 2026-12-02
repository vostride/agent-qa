import { describe, expect, it } from 'vitest'
import type { WorkingMemoryEntry } from '@vostride/agent-qa-schema'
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
} from './loop-harness.js'

interface CaptureCall {
  entries: readonly WorkingMemoryEntry[]
  ctx?: { test?: number; step?: number }
}

function recordingWorkingMemory(): WorkingMemoryPort & { calls: CaptureCall[] } {
  const calls: CaptureCall[] = []
  return {
    calls,
    capture(entries, ctx) {
      calls.push({ entries, ...(ctx !== undefined ? { ctx } : {}) })
    },
    entries: () => [],
    dispose: () => {},
  }
}

function run(workingMemory?: WorkingMemoryPort) {
  const minted = 'user_7Q2X'
  const secretStore = new SecretStore({ MINTED: minted })
  return executeStep(
    'Click on, then make a unique username',
    makeLoopPorts({
      adapter: makeAdapter(),
      planner: makePlanner([
        makeActionPlan({ action: { type: 'click', ref: 'e2' }, stepComplete: false }),
        makeActionPlan({ action: { type: 'uniqueValue', prefix: 'user_' }, stepComplete: true }),
      ]),
      verifier: makeVerifier(),
      uniqueValueGenerator: () => '7Q2X',
      secretRedactor: new SecretRedactor(secretStore),
      ...(workingMemory !== undefined ? { workingMemory } : {}),
    }),
    makeStepContext(),
  )
}

describe('the working-memory entry a uniqueValue writes', () => {
  it("captures the masked value under the prefix, at the minting action's index", async () => {
    const workingMemory = recordingWorkingMemory()
    const result = await run(workingMemory)

    expect(result.status).toBe('passed')
    expect(workingMemory.calls).toEqual([
      {
        entries: [
          {
            key: 'user_',
            value: '[secret:MINTED]',
            kind: 'extracted-value',
            provenance: 'toolResult',
            stepIndex: 1,
          },
        ],
        ctx: { step: 1 },
      },
    ])
  })

  it('with no working memory bound the uniqueValue still succeeds', async () => {
    const result = await run()

    expect(result.status).toBe('passed')
    expect(result.evidence?.subActions[1]?.result.success).toBe(true)
  })
})
