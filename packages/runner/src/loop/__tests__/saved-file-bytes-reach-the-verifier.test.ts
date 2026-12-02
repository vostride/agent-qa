import { describe, expect, it } from 'vitest'
import type { DownloadEvidence } from '@vostride/agent-qa-schema'
import type { ActionResult, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import { makeScreenState } from '@vostride/agent-qa-ctrl/testing'
import { metVerification } from '../../testing/condition-verdicts.js'
import { executeStep } from '../index.js'
import type { ConditionJudgment, Verifier } from '../types.js'
import { makeActionPlan, makeLoopPorts, makePlanner, makeStepContext } from './loop-harness.js'

const DIGEST = 'b'.repeat(64)
const BYTES = new TextEncoder().encode('order,total\nORD-1001,42.50\n')
const INVOICE: DownloadEvidence = {
  suggestedFilename: 'invoice-1042.csv',
  extension: '.csv',
  size: BYTES.length,
  sha256: DIGEST,
  state: 'completed',
}
const ONE_LINE: ConditionJudgment['file'] = {
  name: 'invoice-1042.csv',
  match: 'lines',
  text: 'ORD-1001,42.50',
}

function downloadingAdapter(reads: string[]): PlatformAdapter {
  return {
    platform: 'web',
    async setup() {},
    async cleanup() {},
    async observe() {
      return makeScreenState()
    },
    async execute(): Promise<ActionResult> {
      return { success: true, metadata: { download: [INVOICE] } }
    },
    readDownloadBytes(sha256: string) {
      reads.push(sha256)
      return BYTES
    },
  }
}

function verifierThatNeeds(file: boolean): Verifier {
  return {
    async verify(step, _before, after, action) {
      const met = metVerification({ step, after, action })
      if (!file) return { verification: met }
      return {
        verification: {
          ...met,
          conditions: [{
            ...met.conditions[0]!,
            needs: 'file',
            file: ONE_LINE,
            citations: [{ source: 'action', quote: 'Download "invoice-1042.csv"' }],
          }],
        },
      }
    },
  }
}

async function run(needsFile: boolean) {
  const reads: string[] = []
  const result = await executeStep(
    'Download the invoice',
    makeLoopPorts({
      adapter: downloadingAdapter(reads),
      planner: makePlanner([makeActionPlan({ action: { type: 'click', ref: 'e2' } })]),
      verifier: verifierThatNeeds(needsFile),
      plannerConfig: { maxActions: 1, maxPlanningTurns: 2, previousStepCount: 0 },
    }),
    makeStepContext({ stepInstruction: 'Download the invoice' }),
  )
  return { reads, result, condition: result.evidence?.conditionVerdicts?.conditions[0] }
}

describe('saved-file bytes reach a verifier guard', () => {
  it('a condition that needs the saved file reads it by digest; the guard matches it', async () => {
    const { reads, result, condition } = await run(true)

    expect(reads).toEqual([DIGEST])
    expect(condition).toMatchObject({
      verdict: 'met',
      needs: 'file',
      file: { name: 'match', content: 'match' },
    })
    expect(result.status).toBe('passed')
  })

  it('a condition that needs no saved file reads no bytes', async () => {
    const { reads, result } = await run(false)

    expect(reads).toEqual([])
    expect(result.status).toBe('passed')
  })
})
