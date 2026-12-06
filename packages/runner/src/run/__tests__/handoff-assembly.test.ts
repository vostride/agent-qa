import { describe, expect, it } from 'vitest'

import type {
  Action,
  ActionAnnotation,
  ArtifactRef,
  DeclaredModelProfile,
  InterpolatedVariable,
  MaskFn,
  ModelIdentity,
  RecordingEntry,
  RunId,
  ScopeKey,
  StepEvidence,
  Verdict,
} from '@vostride/agent-qa-schema'
import {
  asRecordId,
  asRef,
  CURRENT_HANDOFF_SCHEMA_VERSION,
  guardCompletedRunHandoff,
} from '@vostride/agent-qa-schema'
import type { RunConfig, RunMemberDescriptor } from '../ports.js'
import type { EarlierAttempt, StepResult, TestResult } from '../../result.js'
import {
  assembleHandoff,
  assemblePerTestOutcome,
  MASKED_HANDOFF_NARRATION_FIELDS,
  skippedPerTestOutcome,
} from '../handoff-assembly.js'
import { makeEmptyServedBrief } from '../../loop/evidence.js'
import { SecretRedactor, SecretStore } from '@vostride/agent-qa-ctrl'
import { makeScreenState } from '@vostride/agent-qa-ctrl/testing'
import { startRun } from '../shell.js'

const scope: ScopeKey = { tier: 'suite', key: 'checkout' }
const member: RunMemberDescriptor = {
  testId: 'checkout-guest-1',
  name: 'Guest checkout with promo',
  filePath: 'checkout.spec.yaml',
}
const modelProfile: DeclaredModelProfile = {
  provider: 'openai-compatible',
  modelId: 'planner-model',
  vision: true,
  maxOutputTokens: 4096,
}
const verifierIdentity: ModelIdentity = {
  provider: 'anthropic-compatible',
  modelId: 'verifier-model',
}

function resultWithoutEvidence(): TestResult {
  return {
    name: 'checkout',
    filePath: 'checkout.test.ts',
    status: 'passed',
    duration: 1,
    steps: [{ name: 'submit order', status: 'passed', duration: 1 }],
  }
}

describe('handoff assembly instrumentation parity', () => {
  it.each(['passed', 'failed'] as const)('stamps member retry evidence on %s results', outcome => {
    const assembled = assemblePerTestOutcome(member,
      { ...resultWithoutEvidence(), status: outcome, retryCount: 2 }, outcome,
      { testIndex: 0, scope, buildOrdinal: 7, mask: text => text })
    expect(JSON.parse(JSON.stringify(assembled))).toMatchObject({ isRerun: true, rerunAttempt: 2 })
  })

  it.each([0, undefined])('omits both retry keys for retryCount %s', retryCount => {
    const assembled = assemblePerTestOutcome(member,
      { ...resultWithoutEvidence(), retryCount }, 'passed',
      { testIndex: 0, scope, buildOrdinal: 7, mask: text => text })
    const serialized = JSON.parse(JSON.stringify(assembled))
    expect(serialized).not.toHaveProperty('isRerun')
    expect(serialized).not.toHaveProperty('rerunAttempt')
  })
  it('copies profile, verifier identity, and digest onto synthesized step evidence', () => {
    const outcome = assemblePerTestOutcome(member, resultWithoutEvidence(), 'passed', {
      testIndex: 0,
      scope,
      buildOrdinal: 7,
      mask: (text) => text,
      modelProfile,
      verifierIdentity,
      toolSchemaDigest: 'digest-1',
    })

    expect(outcome.steps[0].modelProfile).toBe(modelProfile)
    expect(outcome.steps[0].verifierIdentity).toBe(verifierIdentity)
    expect(outcome.steps[0].toolSchemaDigest).toBe('digest-1')
  })

  it('omits instrumentation fields cleanly when synthesis dependencies are absent', () => {
    const outcome = assemblePerTestOutcome(member, resultWithoutEvidence(), 'passed', {
      testIndex: 0,
      scope,
      buildOrdinal: 7,
      mask: (text) => text,
    })

    expect(outcome.steps[0]).not.toHaveProperty('modelProfile')
    expect(outcome.steps[0]).not.toHaveProperty('verifierIdentity')
    expect(outcome.steps[0]).not.toHaveProperty('toolSchemaDigest')
  })

  it('threads member-start evidence context through the shell synthesis call site', async () => {
    const config = {
      runId: 'run-1' as RunId,
      scope,
      executionContext: 'local-headless',
      configDigests: { suiteConfigDigest: 'suite-d', testConfigDigest: 'test-d' },
      buildOrdinal: 7,
      members: [member],
      executor: async (_member, context) => {
        context.setEvidenceContext({ modelProfile, verifierIdentity, toolSchemaDigest: 'digest-1' })
        return resultWithoutEvidence()
      },
    } satisfies RunConfig

    const { handoff } = await startRun(config).done
    const evidence = handoff.tests[0].steps[0]

    expect(evidence.modelProfile).toBe(modelProfile)
    expect(evidence.verifierIdentity).toBe(verifierIdentity)
    expect(evidence.toolSchemaDigest).toBe('digest-1')
  })

  it('stamps assembled handoffs with the current handoff schema version', () => {
    const config = {
      runId: 'run-1' as RunId,
      scope,
      executionContext: 'local-headless',
      configDigests: { suiteConfigDigest: 'suite-d', testConfigDigest: 'test-d' },
      buildOrdinal: 7,
      members: [],
      executor: async () => resultWithoutEvidence(),
    } satisfies RunConfig

    const handoff = assembleHandoff(config, [], 'passed', { startedAt: 1, endedAt: 2 })

    expect(handoff.schemaVersion).toBe(CURRENT_HANDOFF_SCHEMA_VERSION)
  })

  it('persists the durable outcome-exclusion marker only when the run config opts in', () => {
    const ordinaryConfig = {
      runId: 'run-ordinary' as RunId,
      scope,
      executionContext: 'local-headless',
      configDigests: { suiteConfigDigest: 'suite-d', testConfigDigest: 'test-d' },
      buildOrdinal: 7,
      members: [],
      executor: async () => resultWithoutEvidence(),
    } satisfies RunConfig
    const excludedConfig = {
      ...ordinaryConfig,
      runId: 'run-gate' as RunId,
      excludedFromOutcomes: true,
    } satisfies RunConfig

    const ordinary = assembleHandoff(ordinaryConfig, [], 'passed', {
      startedAt: 1,
      endedAt: 2,
    })
    const excluded = assembleHandoff(excludedConfig, [], 'passed', {
      startedAt: 1,
      endedAt: 2,
    })

    expect(ordinary).not.toHaveProperty('excludedFromOutcomes')
    expect(excluded.excludedFromOutcomes).toBe(true)
    expect(JSON.parse(JSON.stringify(excluded))).toHaveProperty('excludedFromOutcomes', true)
  })

  it('assembleHandoff copies RunConfig.plannerLimits verbatim and leaves it absent when absent', () => {
    const ordinaryConfig = {
      runId: 'run-limits' as RunId,
      scope,
      executionContext: 'local-headless',
      configDigests: { suiteConfigDigest: 'suite-d', testConfigDigest: 'test-d' },
      buildOrdinal: 7,
      members: [],
      executor: async () => resultWithoutEvidence(),
    } satisfies RunConfig
    const plannerLimits = {
      maxActions: 30,
      maxPlanningTurns: 30,
      perTest: [{ testName: 'Bulk archive', filePath: 'tests/bulk.yaml', maxActions: 60, maxPlanningTurns: 30 }],
    }
    const limitedConfig = { ...ordinaryConfig, plannerLimits } satisfies RunConfig

    const ordinary = assembleHandoff(ordinaryConfig, [], 'passed', { startedAt: 1, endedAt: 2 })
    const limited = assembleHandoff(limitedConfig, [], 'passed', { startedAt: 1, endedAt: 2 })

    expect(ordinary).not.toHaveProperty('plannerLimits')
    expect(JSON.parse(JSON.stringify(ordinary))).not.toHaveProperty('plannerLimits')
    expect(limited.plannerLimits).toEqual(plannerLimits)
    expect(guardCompletedRunHandoff(JSON.parse(JSON.stringify(limited))).plannerLimits).toEqual(plannerLimits)
  })
})

describe('§A9 rootCause attach (presence rule)', () => {
  const environmentVerdict: Verdict = {
    class: 'environment',
    producer: 'deterministic-classifier',
    confidence: 1,
    evidence: {
      citedSteps: [0],
      citedAnchors: [],
      citedArtifacts: [],
      rationale: 'health probe: 503 in 230ms',
    },
    memoryMisdirectionRuledOut: true,
    perTest: 0,
  }

  it('carries a supplied verdict verbatim onto the assembled outcome', () => {
    const outcome = assemblePerTestOutcome(
      member,
      resultWithoutEvidence(),
      'failed',
      { testIndex: 0, scope, buildOrdinal: 7, mask: (text) => text },
      environmentVerdict,
    )

    expect(outcome.rootCause).toBe(environmentVerdict)
  })

  it('leaves the rootCause key ABSENT (not undefined-valued) when no verdict is supplied', () => {
    const outcome = assemblePerTestOutcome(member, resultWithoutEvidence(), 'passed', {
      testIndex: 0,
      scope,
      buildOrdinal: 7,
      mask: (text) => text,
    })

    expect('rootCause' in outcome).toBe(false)
    expect(JSON.stringify(outcome)).not.toContain('rootCause')
  })

  it('keeps the handoff top-level shape unchanged — rootCause rides tests[] only', () => {
    const config = {
      runId: 'run-1' as RunId,
      scope,
      executionContext: 'local-headless',
      configDigests: { suiteConfigDigest: 'suite-d', testConfigDigest: 'test-d' },
      buildOrdinal: 7,
      members: [member],
      executor: async () => resultWithoutEvidence(),
    } satisfies RunConfig
    const perTest = assemblePerTestOutcome(
      member,
      resultWithoutEvidence(),
      'failed',
      { testIndex: 0, scope, buildOrdinal: 7, mask: (text) => text },
      environmentVerdict,
    )

    const handoff = assembleHandoff(config, [perTest], 'failed', { startedAt: 1, endedAt: 2 })

    expect(Object.keys(handoff).sort()).toEqual([
      'aggregateVerdict',
      'buildOrdinal',
      'configDigests',
      'endedAt',
      'executionContext',
      'runId',
      'schemaVersion',
      'scope',
      'startedAt',
      'tests',
    ])
  })
})

describe('the infrastructure outcome on the assembled outcome', () => {
  const DROPPED = 'Remote grid ended the session while this test ran with token GRID_TOKEN.'

  function disconnected(): TestResult {
    return {
      ...resultWithoutEvidence(),
      status: 'failed',
      failureSummary: DROPPED,
      infrastructure: { cause: 'session-disconnected', message: DROPPED },
    }
  }

  it('stamps the result\'s outcome, its message through the run mask', () => {
    const outcome = assemblePerTestOutcome(member, disconnected(), 'failed', {
      testIndex: 0,
      scope,
      buildOrdinal: 7,
      mask: (text) => text.replaceAll('GRID_TOKEN', '[MASKED]'),
    })

    expect(outcome.infrastructure).toEqual({
      cause: 'session-disconnected',
      message: 'Remote grid ended the session while this test ran with token [MASKED].',
    })
  })

  it('leaves the infrastructure key absent when the result has no outcome', () => {
    const outcome = assemblePerTestOutcome(
      member,
      { ...resultWithoutEvidence(), status: 'failed', failureSummary: DROPPED },
      'failed',
      { testIndex: 0, scope, buildOrdinal: 7, mask: (text) => text },
    )

    expect('infrastructure' in outcome).toBe(false)
  })
})

describe('stable test identity — filePath + human testName', () => {
  it('populates filePath and human testName from the descriptor on assembled outcomes', () => {
    const outcome = assemblePerTestOutcome(member, resultWithoutEvidence(), 'passed', {
      testIndex: 0,
      scope,
      buildOrdinal: 7,
      mask: (text) => text,
    })

    expect(outcome.filePath).toBe('checkout.spec.yaml')
    expect(outcome.testName).toBe('Guest checkout with promo')
    expect(outcome.testName).not.toBe(outcome.testId)
  })

  it('populates filePath and human testName from the descriptor on skipped outcomes', () => {
    const skipped = skippedPerTestOutcome(member, 3)

    expect(skipped.filePath).toBe('checkout.spec.yaml')
    expect(skipped.testName).toBe('Guest checkout with promo')
    expect(skipped.testName).not.toBe(skipped.testId)
    expect(skipped.outcome).toBe('skipped')
  })
})

describe('StepEvidence.planSource marker', () => {
  const procedureId = asRecordId('procedure-flow-login-0123456789abcdef')

  function evidenceWith(planSource: NonNullable<StepEvidence['planSource']>): StepEvidence {
    return {
      stepIndex: 0,
      stepText: 'log in',
      cacheStatus: 'miss',
      servedBrief: makeEmptyServedBrief(scope, 7),
      subActions: [],
      verifierVerdict: { pass: true, reasoning: 'ok' },
      planSource,
    }
  }

  it('both variants typecheck and survive a handoff JSON round-trip through the one guard', () => {
    const replayStep = evidenceWith({
      kind: 'procedure-replay',
      procedureId,
      guard: { checksPassed: 3, total: 3 },
    })
    const hintStep = evidenceWith({ kind: 'procedure-hint', procedureId })
    const config = {
      runId: 'run-1' as RunId,
      scope,
      executionContext: 'local-headless',
      configDigests: { suiteConfigDigest: 'suite-d', testConfigDigest: 'test-d' },
      buildOrdinal: 7,
      members: [member],
      executor: async () => resultWithoutEvidence(),
    } satisfies RunConfig
    const perTest = {
      testId: 'checkout-guest-1',
      testName: 'Guest checkout with promo',
      testIndex: 0,
      filePath: 'checkout.spec.yaml',
      outcome: 'passed' as const,
      steps: [replayStep, hintStep],
    }

    const handoff = assembleHandoff(config, [perTest], 'passed', { startedAt: 1, endedAt: 2 })
    const reloaded = guardCompletedRunHandoff(JSON.parse(JSON.stringify(handoff)))

    expect(reloaded.tests[0].steps[0].planSource).toEqual({
      kind: 'procedure-replay',
      procedureId,
      guard: { checksPassed: 3, total: 3 },
    })
    expect(reloaded.tests[0].steps[1].planSource).toEqual({ kind: 'procedure-hint', procedureId })
    // planSource never touches the cached-provenance surface.
    expect(reloaded.tests[0].steps[0].cacheStatus).toBe('miss')
  })

  it('records a guard miss on the replay variant', () => {
    const step = evidenceWith({
      kind: 'procedure-replay',
      procedureId,
      guard: {
        checksPassed: 1,
        total: 3,
        miss: { procedureStepIndex: 1, reason: 'descriptor-ambiguous' },
      },
    })

    expect(step.planSource?.kind).toBe('procedure-replay')
    expect(
      step.planSource?.kind === 'procedure-replay' ? step.planSource.guard.miss?.reason : undefined,
    ).toBe('descriptor-ambiguous')
  })
})

// The masker is the product's own declared-secret SecretRedactor, the one a run threads.
describe('real step evidence is masked at rest', () => {
  const CREDENTIAL = 'zz-populated-secret-7f3a91c2'
  const EMAIL = 'qa-person@example.com'
  const STEP_TEXT = `Acknowledge the notice using ${CREDENTIAL}.`
  const PLANNED_ACTION: Action = {
    type: 'fill',
    ref: asRef('e1'),
    text: CREDENTIAL,
    clearMode: 'replace',
    submit: false,
  }
  const INTERPOLATED: InterpolatedVariable[] = [{ name: 'LOGIN_USER', value: EMAIL }]
  const SCREENSHOT_REF: ArtifactRef = { id: 'decision-0', sha: 'a'.repeat(64) }
  const ANNOTATION: ActionAnnotation = {
    kind: 'point',
    viewport: { width: 390, height: 844 },
    point: { x: 195, y: 222 },
  }

  function seededMask(): MaskFn {
    const redactor = new SecretRedactor(
      new SecretStore({ OPERATOR_TOKEN: CREDENTIAL, LOGIN_USER: EMAIL }),
    )
    return (text: string) => redactor.redactString(text)
  }

  function realEvidence(): StepEvidence {
    return {
      stepIndex: 0,
      stepText: STEP_TEXT,
      cacheStatus: 'miss',
      servedBrief: makeEmptyServedBrief(scope, 7),
      subActions: [
        {
          plan: `Type ${CREDENTIAL} into the field the notice names for ${EMAIL}`,
          plannedAction: PLANNED_ACTION,
          stateBefore: makeScreenState(),
          result: {
            success: false,
            error: `Cannot acknowledge: the notice names ${EMAIL} as contact, the operator credential ${CREDENTIAL} was refused`,
            data: { echoed: `server saw ${EMAIL}` },
            metadata: { header: `authorization ${CREDENTIAL}` },
            annotation: ANNOTATION,
          },
          decisionScreenshotRef: SCREENSHOT_REF,
        },
      ],
      verifierVerdict: { pass: false, reasoning: `verifier read ${EMAIL} in the notice` },
      interpolatedVariables: INTERPOLATED,
    }
  }

  function resultWithEvidence(evidence: StepEvidence): TestResult {
    return {
      name: 'checkout',
      filePath: 'checkout.test.ts',
      status: 'failed',
      duration: 1,
      steps: [{ name: evidence.stepText, status: 'failed', duration: 1, evidence }],
    }
  }

  function assembleOnce(mask: MaskFn): StepEvidence {
    const outcome = assemblePerTestOutcome(member, resultWithEvidence(realEvidence()), 'failed', {
      testIndex: 0,
      scope,
      buildOrdinal: 7,
      mask,
    })
    return outcome.steps[0]
  }

  function assembleEvidence(evidence: StepEvidence, mask: MaskFn): StepEvidence {
    const outcome = assemblePerTestOutcome(member, resultWithEvidence(evidence), 'failed', {
      testIndex: 0,
      scope,
      buildOrdinal: 7,
      mask,
    })
    return outcome.steps[0]
  }

  it('folds a PARTIAL value through unchanged instead of throwing — the totality it states', () => {
    // The schema declares `plan`, `result` and `reasoning` required, so a well-typed producer
    // never gets here. This fold transforms a value it did not construct, and its doc block
    // promises a partial one comes out as it went in rather than gaining an undefined-valued key
    // or throwing — a promise the next caller reads before deciding it is safe to reuse.
    const partial = {
      stepIndex: 0,
      stepText: STEP_TEXT,
      cacheStatus: 'miss',
      servedBrief: makeEmptyServedBrief(scope, 7),
      subActions: [{ plannedAction: PLANNED_ACTION, stateBefore: makeScreenState() }],
      verifierVerdict: { pass: false },
    } as unknown as StepEvidence

    const step = assembleEvidence(partial, seededMask())
    const subAction = step.subActions[0] as Partial<StepEvidence['subActions'][number]>

    // ABSENT, not undefined-valued: a key that survives as a hole reappears after a JSON round
    // trip as a field the consumer must now defend against.
    expect('plan' in subAction).toBe(false)
    expect('result' in subAction).toBe(false)
    expect('reasoning' in step.verifierVerdict).toBe(false)
    // What is present rides through untouched.
    expect(subAction.plannedAction).toEqual(PLANNED_ACTION)
    expect(step.stepText).toBe(STEP_TEXT)
  })

  it('pins MASKED_HANDOFF_NARRATION_FIELDS by value — a later edit reds by NAME, not only behaviourally', () => {
    expect(MASKED_HANDOFF_NARRATION_FIELDS).toEqual([
      'verifierVerdict.reasoning',
      'subActions[].plan',
      'subActions[].result.error',
      'subActions[].result.data',
      'subActions[].result.metadata',
    ])
  })

  it('masks the narration set through the run OWN MaskFn — one masker, no second detector', () => {
    const step = assembleOnce(seededMask())
    const subAction = step.subActions[0]

    expect(step.verifierVerdict.reasoning).toBe('verifier read [secret:LOGIN_USER] in the notice')
    expect(subAction.plan).toBe(
      'Type [secret:OPERATOR_TOKEN] into the field the notice names for [secret:LOGIN_USER]',
    )
    expect(subAction.result.error).toBe(
      'Cannot acknowledge: the notice names [secret:LOGIN_USER] as contact, the operator credential [secret:OPERATOR_TOKEN] was refused',
    )
    expect(subAction.result.data).toEqual({ echoed: 'server saw [secret:LOGIN_USER]' })
    expect(subAction.result.metadata).toEqual({ header: 'authorization [secret:OPERATOR_TOKEN]' })
  })

  it('leaves stepText, plannedAction and interpolatedVariables BYTE-IDENTICAL (the provenance carve-out)', () => {
    const step = assembleOnce(seededMask())

    expect(step.stepText).toBe(STEP_TEXT)
    expect(step.subActions[0].plannedAction).toEqual(PLANNED_ACTION)
    expect(step.interpolatedVariables).toEqual(INTERPOLATED)
    // the exact-match the emit fold depends on: the binding value is still findable in the action
    expect(JSON.stringify(step.subActions[0].plannedAction)).toContain(CREDENTIAL)
    expect(step.interpolatedVariables?.[0].value).toBe(EMAIL)
  })

  it('leaves the untouched-by-construction members deep-equal to the input', () => {
    const input = realEvidence()
    const step = assembleOnce(seededMask())
    const subAction = step.subActions[0]

    expect(subAction.stateBefore).toEqual(input.subActions[0].stateBefore)
    expect(subAction.result.success).toBe(false)
    expect(subAction.result.annotation).toEqual(ANNOTATION)
    expect(subAction.decisionScreenshotRef).toEqual(SCREENSHOT_REF)
    expect(step.servedBrief).toEqual(input.servedBrief)
  })

  it('is a FIXED POINT — assembling twice through the same context yields byte-identical steps', () => {
    const mask = seededMask()
    const first = assembleOnce(mask)
    const second = assemblePerTestOutcome(member, resultWithEvidence(first), 'failed', {
      testIndex: 0,
      scope,
      buildOrdinal: 7,
      mask,
    }).steps[0]

    expect(JSON.stringify(second)).toBe(JSON.stringify(first))
  })

  it('still round-trips through the one handoff guard — only string VALUES moved', () => {
    const config = {
      runId: 'run-mask' as RunId,
      scope,
      executionContext: 'local-headless',
      configDigests: { suiteConfigDigest: 'suite-d', testConfigDigest: 'test-d' },
      buildOrdinal: 7,
      members: [member],
      executor: async () => resultWithoutEvidence(),
    } satisfies RunConfig
    const outcome = assemblePerTestOutcome(
      member,
      resultWithEvidence(realEvidence()),
      'failed',
      { testIndex: 0, scope, buildOrdinal: 7, mask: seededMask() },
    )

    const handoff = assembleHandoff(config, [outcome], 'failed', { startedAt: 1, endedAt: 2 })
    const reloaded = guardCompletedRunHandoff(JSON.parse(JSON.stringify(handoff)))

    expect(reloaded.tests[0].steps[0].subActions[0].result.error).toContain('[secret:LOGIN_USER]')
    expect(reloaded.tests[0].steps[0].stepText).toBe(STEP_TEXT)
  })
})

describe('every earlier attempt on the assembled outcome', () => {
  const SECRET = 'zz-attempt-secret-41d0'
  const runId = 'run-attempts' as RunId

  function attemptMask(): MaskFn {
    const redactor = new SecretRedactor(new SecretStore({ ATTEMPT_TOKEN: SECRET }))
    return (text: string) => redactor.redactString(text)
  }

  function video(char: string): RecordingEntry {
    const sha = char.repeat(64)
    return {
      state: 'present',
      ref: { id: `recording:${sha}`, sha },
      contentType: 'video/webm',
      byteLength: 10,
    }
  }

  function stepEvidence(pass: boolean): StepEvidence {
    return {
      stepIndex: 0,
      stepText: 'Open the status page',
      cacheStatus: 'miss',
      servedBrief: makeEmptyServedBrief(scope, 7),
      subActions: [
        {
          plan: `Open the page with ${SECRET}`,
          plannedAction: { type: 'navigate', to: 'url', url: 'https://example.test/status' },
          stateBefore: makeScreenState({ timestamp: pass ? 2 : 1 }),
          result: { success: pass, ...(pass ? {} : { error: `refused ${SECRET}` }) },
        },
      ],
      verifierVerdict: { pass, reasoning: `the page showed ${SECRET}` },
    }
  }

  function ranAttempt(
    attempt: number,
    outcome: 'passed' | 'failed' | 'timeout',
    extra: Partial<TestResult> = {},
  ): EarlierAttempt {
    const passed = outcome === 'passed'
    return {
      attempt,
      outcome,
      result: {
        name: 'status',
        filePath: 'status.test.ts',
        status: passed ? 'passed' : 'failed',
        duration: 100 + attempt,
        ...(passed ? {} : { failureSummary: `attempt ${attempt} saw ${SECRET}` }),
        recording: video(String(attempt)),
        steps: [
          {
            name: 'Open the status page',
            status: passed ? 'passed' : 'failed',
            duration: 1,
            evidence: stepEvidence(passed),
          },
        ],
        ...extra,
      },
    }
  }

  function finalResult(earlier: EarlierAttempt[], extra: Partial<TestResult> = {}): TestResult {
    return {
      name: 'status',
      filePath: 'status.test.ts',
      status: 'passed',
      duration: 900,
      lastAttemptDuration: 40,
      recording: video('f'),
      retryCount: earlier.length,
      steps: [
        {
          name: 'Open the status page',
          status: 'passed',
          duration: 1,
          evidence: stepEvidence(true),
        },
      ],
      ...(earlier.length > 0 ? { earlierAttempts: earlier } : {}),
      ...extra,
    }
  }

  const firstCause: Verdict = {
    class: 'app_bug',
    producer: 'deterministic-classifier',
    confidence: 0.6,
    evidence: { citedSteps: [0], citedAnchors: [], citedArtifacts: [], rationale: 'refused' },
    memoryMisdirectionRuledOut: true,
    perTest: 0,
  }

  function assemble(result: TestResult, mask: MaskFn = attemptMask()) {
    return assemblePerTestOutcome(
      member,
      result,
      'passed',
      { testIndex: 0, scope, buildOrdinal: 7, mask },
      undefined,
      { runId, attemptRootCauses: new Map([[0, firstCause]]) },
    )
  }

  function twoEarlier(): EarlierAttempt[] {
    return [
      ranAttempt(0, 'failed', {
        infrastructure: { cause: 'session-disconnected', message: `lost ${SECRET}` },
      }),
      ranAttempt(1, 'timeout', {
        steps: [{ name: 'Open the status page', status: 'failed', duration: 1, error: 'late' }],
      }),
    ]
  }

  it('writes every earlier attempt with its own record, then the last with no steps', () => {
    const mask = attemptMask()
    const attempts = assemble(finalResult(twoEarlier()), mask).attempts

    expect(attempts).toHaveLength(3)
    expect(attempts?.[0]).toEqual({
      attempt: 0,
      outcome: 'failed',
      durationMs: 100,
      failureSummary: 'attempt 0 saw [secret:ATTEMPT_TOKEN]',
      recording: video('0'),
      infrastructure: { cause: 'session-disconnected', message: 'lost [secret:ATTEMPT_TOKEN]' },
      rootCause: firstCause,
      steps: [assemble(finalResult([], { steps: twoEarlier()[0]!.result!.steps }), mask).steps[0]],
    })
    expect(attempts?.[1]).toMatchObject({
      attempt: 1,
      outcome: 'timeout',
      durationMs: 101,
      recording: video('1'),
    })
    expect(attempts?.[1]).not.toHaveProperty('rootCause')
    expect(attempts?.[2]).toEqual({
      attempt: 2,
      outcome: 'passed',
      durationMs: 40,
      recording: video('f'),
    })
  })

  it.each([1, 2, 3])(
    'every earlier attempt on a result is an entry of the handoff attempts, with %i earlier',
    count => {
      const earlier = Array.from({ length: count }, (_, attempt) => ranAttempt(attempt, 'failed'))
      const attempts = assemble(finalResult(earlier)).attempts ?? []

      expect(attempts.map(entry => [entry.attempt, entry.outcome])).toEqual([
        ...earlier.map(entry => [entry.attempt, entry.outcome]),
        [count, 'passed'],
      ])
      expect(attempts.slice(0, -1).every(entry => entry.steps?.length === 1)).toBe(true)
      expect(attempts.at(-1)).not.toHaveProperty('steps')
    },
  )

  it('a result with no earlier attempt writes no attempts key', () => {
    expect(assemble(finalResult([]))).not.toHaveProperty('attempts')
  })

  it('masks a declared secret in every earlier attempt narration, sentence and infrastructure', () => {
    const attempts = assemble(finalResult(twoEarlier())).attempts
    const written = JSON.stringify(attempts)

    expect(written).not.toContain(SECRET)
    expect(attempts?.[0]?.steps?.[0]?.verifierVerdict.reasoning).toBe(
      'the page showed [secret:ATTEMPT_TOKEN]',
    )
    expect(attempts?.[0]?.steps?.[0]?.subActions[0]?.plan).toBe(
      'Open the page with [secret:ATTEMPT_TOKEN]',
    )
    expect(attempts?.[0]?.failureSummary).toBe('attempt 0 saw [secret:ATTEMPT_TOKEN]')
    expect(attempts?.[0]?.infrastructure?.message).toBe('lost [secret:ATTEMPT_TOKEN]')
  })

  it('masks a declared secret in an earlier attempt step text, planned action, screen state and values', () => {
    const base = stepEvidence(false)
    const evidence: StepEvidence = {
      ...base,
      stepText: `Sign in as ${SECRET}`,
      subActions: [
        {
          ...base.subActions[0]!,
          plannedAction: {
            type: 'fill',
            ref: asRef('e1'),
            text: SECRET,
            clearMode: 'replace',
            submit: false,
          },
          stateBefore: makeScreenState({ url: `https://example.test/?token=${SECRET}` }),
        },
      ],
      interpolatedVariables: [{ name: 'ATTEMPT_TOKEN', value: SECRET }],
    }
    const step: StepResult = { name: evidence.stepText, status: 'failed', duration: 1, evidence }
    const outcome = assemble(
      finalResult([ranAttempt(0, 'failed', { steps: [step] })], { steps: [step] }),
    )

    const kept = outcome.attempts?.[0]?.steps?.[0]
    expect(kept?.stepText).toBe('Sign in as [secret:ATTEMPT_TOKEN]')
    expect(kept?.subActions[0]?.plannedAction).toMatchObject({ text: '[secret:ATTEMPT_TOKEN]' })
    expect(kept?.subActions[0]?.stateBefore.url).toBe(
      'https://example.test/?token=[secret:ATTEMPT_TOKEN]',
    )
    expect(kept?.interpolatedVariables).toEqual([
      { name: 'ATTEMPT_TOKEN', value: '[secret:ATTEMPT_TOKEN]' },
    ])
    expect(JSON.stringify(outcome.attempts)).not.toContain(SECRET)

    const last = outcome.steps[0]
    expect(last?.stepText).toBe(evidence.stepText)
    expect(last?.subActions[0]?.plannedAction).toEqual(evidence.subActions[0]!.plannedAction)
    expect(last?.subActions[0]?.stateBefore.url).toBe(evidence.subActions[0]!.stateBefore.url)
    expect(last?.interpolatedVariables).toEqual(evidence.interpolatedVariables)

    const config = {
      runId,
      scope,
      executionContext: 'local-headless',
      configDigests: { suiteConfigDigest: 'suite-d', testConfigDigest: 'test-d' },
      buildOrdinal: 7,
      members: [member],
      executor: async () => resultWithoutEvidence(),
    } satisfies RunConfig
    const handoff = assembleHandoff(config, [outcome], 'passed', { startedAt: 1, endedAt: 2 })
    const reloaded = guardCompletedRunHandoff(JSON.parse(JSON.stringify(handoff)))
    expect(reloaded.tests[0]?.attempts).toEqual(JSON.parse(JSON.stringify(outcome.attempts)))
  })

  it('synthesizes evidence for an earlier attempt step that has none, as for the last attempt', () => {
    const mask = attemptMask()
    const step = { name: `Open ${SECRET}`, status: 'failed' as const, duration: 1, error: 'late' }
    const earlier = [ranAttempt(0, 'failed', { steps: [step] })]
    const outcome = assemble(finalResult(earlier, { steps: [step] }), mask)

    expect(outcome.attempts?.[0]?.steps).toEqual([outcome.steps[0]])
    expect(outcome.attempts?.[0]?.steps?.[0]).toMatchObject({
      cacheStatus: 'bypass',
      stepText: 'Open [secret:ATTEMPT_TOKEN]',
    })
  })

  it('every earlier attempt a skipped member ran in is kept, then its skipped last attempt', () => {
    const mask = attemptMask()
    const earlier: EarlierAttempt[] = [ranAttempt(0, 'passed'), ranAttempt(1, 'failed')]
    const skipped = skippedPerTestOutcome(member, 2, undefined, earlier, {
      scope,
      buildOrdinal: 7,
      mask,
      attemptRootCauses: new Map([[1, firstCause]]),
    })

    expect(skipped.outcome).toBe('skipped')
    expect(skipped.steps).toEqual([])
    expect(skipped.attempts?.map(entry => [entry.attempt, entry.outcome])).toEqual([
      [0, 'passed'],
      [1, 'failed'],
      [2, 'skipped'],
    ])
    expect(skipped.attempts?.[1]).toMatchObject({ rootCause: firstCause, durationMs: 101 })
    expect(skipped.attempts?.[2]).toEqual({ attempt: 2, outcome: 'skipped' })
    expect(JSON.stringify(skipped)).not.toContain(SECRET)
    expect(skippedPerTestOutcome(member, 2)).not.toHaveProperty('attempts')
  })

  it('derives rerunOrigin from the first earlier attempt that failed, after one that passed', () => {
    const earlier = [ranAttempt(0, 'passed'), ranAttempt(1, 'failed'), ranAttempt(2, 'timeout')]
    const outcome = assemblePerTestOutcome(
      member,
      finalResult(earlier),
      'passed',
      { testIndex: 0, scope, buildOrdinal: 7, mask: attemptMask() },
      undefined,
      { runId, attemptRootCauses: new Map([[1, { ...firstCause, perTest: 0 }]]) },
    )

    expect(outcome.rerunOrigin).toMatchObject({
      attempt: 1,
      outcome: 'failed',
      rootCause: { class: 'app_bug' },
    })
    expect(outcome.rerunOrigin?.decisions).toHaveLength(1)
  })

  it('writes no rerunOrigin when no earlier attempt failed or none is below the retry count', () => {
    expect(assemble(finalResult([ranAttempt(0, 'passed')]))).not.toHaveProperty('rerunOrigin')
    expect(
      assemble(finalResult([ranAttempt(0, 'failed')], { retryCount: undefined })),
    ).not.toHaveProperty('rerunOrigin')
  })

  it('the handoff holding every earlier attempt passes the loader', () => {
    const config = {
      runId,
      scope,
      executionContext: 'local-headless',
      configDigests: { suiteConfigDigest: 'suite-d', testConfigDigest: 'test-d' },
      buildOrdinal: 7,
      members: [member],
      executor: async () => resultWithoutEvidence(),
    } satisfies RunConfig
    const outcome = assemble(finalResult(twoEarlier()))
    const handoff = assembleHandoff(config, [outcome], 'passed', { startedAt: 1, endedAt: 2 })
    const reloaded = guardCompletedRunHandoff(JSON.parse(JSON.stringify(handoff)))

    expect(reloaded.tests[0]?.attempts).toEqual(JSON.parse(JSON.stringify(outcome.attempts)))
    expect(reloaded.tests[0]?.rerunOrigin?.attempt).toBe(0)
  })

  it('a suite run writes every earlier attempt of each member, the skipped ones included', async () => {
    const suite = (id: string): RunMemberDescriptor => ({
      testId: id,
      name: `test ${id}`,
      filePath: `${id}.test.ts`,
      failFastGroup: 'suite',
      exclusiveLane: 'suite-lane',
    })
    const failed = (id: string): TestResult => ({
      name: id,
      filePath: `${id}.test.ts`,
      status: 'failed',
      duration: 2,
      failureSummary: `${id} saw ${SECRET}`,
      steps: [{ name: 'a step', status: 'failed', duration: 1, error: `${id} saw ${SECRET}` }],
    })
    const runs = new Map<string, number>()
    const script: Record<string, (run: number) => TestResult> = {
      a: run => (run === 0 ? { ...resultWithoutEvidence(), name: 'a' } : failed('a')),
      b: () => failed('b'),
    }
    const config = {
      runId,
      scope,
      executionContext: 'local-headless',
      configDigests: { suiteConfigDigest: 'suite-d', testConfigDigest: 'test-d' },
      buildOrdinal: 7,
      secretRedactor: new SecretRedactor(new SecretStore({ ATTEMPT_TOKEN: SECRET })),
      members: [suite('a'), suite('b'), suite('c')],
      groupAttempts: { retriesFor: () => 1, restart: async () => {} },
      executor: async (descriptor: RunMemberDescriptor) => {
        const run = runs.get(descriptor.testId) ?? 0
        runs.set(descriptor.testId, run + 1)
        return script[descriptor.testId]!(run)
      },
    } satisfies RunConfig

    const { handoff } = await startRun(config).done
    const loaded = guardCompletedRunHandoff(JSON.parse(JSON.stringify(handoff)))
    const [a, b, c] = loaded.tests

    expect(a?.outcome).toBe('failed')
    expect(a?.attempts?.map(entry => [entry.attempt, entry.outcome])).toEqual([
      [0, 'passed'],
      [1, 'failed'],
    ])
    expect(b?.outcome).toBe('skipped')
    expect(b?.attempts?.map(entry => [entry.attempt, entry.outcome])).toEqual([
      [0, 'failed'],
      [1, 'skipped'],
    ])
    expect(b?.attempts?.[0]?.rootCause?.perTest).toBe(1)
    expect(b?.attempts?.[0]?.steps).toHaveLength(1)
    expect(c?.attempts?.map(entry => [entry.attempt, entry.outcome])).toEqual([
      [0, 'skipped'],
      [1, 'skipped'],
    ])
    expect(JSON.stringify(loaded.tests)).not.toContain(SECRET)
  })
})
