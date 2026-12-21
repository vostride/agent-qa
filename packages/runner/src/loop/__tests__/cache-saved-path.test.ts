import { describe, expect, it, vi } from 'vitest'
import type { ConditionCitation, ScreenState } from '@vostride/agent-qa-schema'
import { SecretRedactor, SecretStore } from '@vostride/agent-qa-ctrl'
import {
  APP_OBSERVED_DATA_CLOSE,
  APP_OBSERVED_DATA_OPEN,
  escapeAppObservedDataMarkers,
} from '@vostride/agent-qa-safety'
import { buildVerificationPrompt } from '../prompts.js'
import * as conditions from '../requested-conditions.js'
import { SOURCE_PART_MARK } from '../source-parts.js'
import { readLine, type VerifierStepRecord } from '../step-record.js'
import type { ActionPlan, ConditionJudgment, Verifier } from '../types.js'
import { metVerification } from '../../testing/condition-verdicts.js'
import { WorkingMemoryStore } from '../working-memory/store.js'
import { makeActionPlan, makeVerifier } from './loop-harness.js'
import {
  CLICK_SAVE,
  adapterOver,
  FILL_EMAIL,
  FILL_NAME,
  STEP,
  el,
  forgetCalls,
  formScreens,
  recordingCache,
  runStep,
  scriptedPlanner,
  screen,
  silentPlanner,
} from './fixtures/saved-path.js'
import type { RecordingCache } from './fixtures/saved-path.js'

function watchedVerifier(
  cache: RecordingCache,
  inner: Verifier = makeVerifier(),
): Verifier & { setsSeen: number[] } {
  const setsSeen: number[] = []
  return {
    setsSeen,
    async verify(...args) {
      setsSeen.push(cache.sets.length)
      return inner.verify(...args)
    },
  }
}

describe('a passing step saves its whole path', () => {
  it('a passing step of several turns saves every turn once the verifier passes, and an unchanged rerun replays them with no planner call', async () => {
    const cache = recordingCache()
    const verifier = watchedVerifier(cache)
    const first = await runStep({
      cache,
      planner: scriptedPlanner([FILL_NAME, FILL_EMAIL, CLICK_SAVE]),
      verifier,
    })

    expect(first.status).toBe('passed')
    expect(verifier.setsSeen).toEqual([0])
    expect(cache.sets).toEqual(cache.gets.map((get) => get.key))
    expect(new Set(cache.sets).size).toBe(3)
    expect(cache.sets.map((key) => cache.store.get(key)!.completesStep)).toEqual([
      false,
      false,
      true,
    ])

    forgetCalls(cache)
    const planner = silentPlanner()
    const second = await runStep({ cache, planner })

    expect(second.status).toBe('passed')
    expect(planner.calls).toBe(0)
    expect(cache.gets).toHaveLength(3)
    expect(cache.gets.every((get) => get.hit)).toBe(true)
    expect(second.evidence!.cacheStatus).toBe('hit')
    expect(cache.sets).toEqual([])
  })

  it('a step that fails saves nothing', async () => {
    const cache = recordingCache()
    const giveUp = makeActionPlan({
      reasoning: 'The contact cannot be saved',
      action: { type: 'delay', ms: 0 },
      stepComplete: false,
      stepFailed: true,
    })
    const result = await runStep({
      cache,
      planner: scriptedPlanner([FILL_NAME, FILL_EMAIL, CLICK_SAVE, giveUp]),
      verifier: makeVerifier([{ success: false, reasoning: 'The contact is not saved' }]),
    })

    expect(result.status).toBe('failed')
    expect(cache.sets).toEqual([])
  })

  it('a failed turn leaves no gap in the saved path', async () => {
    const cache = recordingCache()
    const first = await runStep({
      cache,
      planner: scriptedPlanner([FILL_NAME, FILL_NAME, FILL_EMAIL, CLICK_SAVE]),
      results: [{ success: false, error: 'The field did not take the text' }],
    })

    expect(first.status).toBe('passed')
    expect(cache.gets[1].key).toBe(cache.gets[0].key)
    expect(cache.sets).toEqual(cache.gets.slice(1).map((get) => get.key))
    expect(new Set(cache.sets).size).toBe(3)

    forgetCalls(cache)
    const planner = silentPlanner()
    const second = await runStep({ cache, planner })

    expect(second.status).toBe('passed')
    expect(planner.calls).toBe(0)
    expect(cache.gets.every((get) => get.hit)).toBe(true)
    expect(second.evidence!.cacheStatus).toBe('hit')
  })

  it('a turn that cannot replay keeps its place, so the rerun plans it live before replaying the saved turn after it', async () => {
    const termsScreens = (): ScreenState[] => [
      screen('https://signup.test/terms', [
        el('e1', 'checkbox', 'Accept the terms', 120),
        el('e2', 'button', 'Submit', 180),
      ]),
      screen('https://signup.test/terms', [
        el('e1', 'checkbox', 'Accept the terms', 120, 'checked'),
        el('e2', 'button', 'Submit', 180),
      ]),
      screen('https://signup.test/done', [el('e1', 'heading', 'Thanks for signing up', 80)]),
    ]
    const tapTerms = makeActionPlan({
      reasoning: 'Tick the terms box',
      action: { type: 'tapCoordinate', x: 30, y: 142 },
      stepComplete: false,
    })
    const submit = makeActionPlan({
      reasoning: 'Submit the form',
      action: { type: 'click', ref: 'e2' },
      stepComplete: true,
    })
    const cache = recordingCache()
    const first = await runStep({
      cache,
      screens: termsScreens(),
      planner: scriptedPlanner([tapTerms, submit]),
    })

    expect(first.status).toBe('passed')
    expect(cache.gets[1].key).not.toBe(cache.gets[0].key)
    expect(cache.sets).toEqual([cache.gets[1].key])

    forgetCalls(cache)
    const adapter = adapterOver(termsScreens())
    const planner = scriptedPlanner([tapTerms])
    const second = await runStep({ cache, planner, adapter })

    expect(second.status).toBe('passed')
    expect(cache.gets.map((get) => get.hit)).toEqual([false, true])
    expect(adapter.executed.map((action) => action.type)).toEqual(['tapCoordinate', 'click'])
    expect(planner.calls).toBe(1)
    expect(second.evidence!.cacheStatus).toBe('miss')
  })

  it('a rerun that needs a live turn after replaying saved turns is a miss, and only the live turn is saved', async () => {
    const cache = recordingCache()
    await runStep({ cache, planner: scriptedPlanner([FILL_NAME, FILL_EMAIL, CLICK_SAVE]) })

    forgetCalls(cache)
    const planner = scriptedPlanner([CLICK_SAVE])
    const second = await runStep({ cache, planner, screens: formScreens(true) })

    expect(second.status).toBe('passed')
    expect(cache.gets.map((get) => get.hit)).toEqual([true, true, false])
    expect(planner.calls).toBe(1)
    expect(second.evidence!.cacheStatus).toBe('miss')
    expect(cache.sets).toEqual([cache.gets[2].key])
    expect(cache.store.get(cache.gets[2].key)!.completesStep).toBe(true)
  })
})

function reportScreens(): ScreenState[] {
  const [blank, named] = formScreens()
  const saved = screen('https://contacts.test/saved', [el('e1', 'heading', 'Contact saved', 80)])
  return [blank, named, saved]
}

const REPORT_TEXT = 'Ada is listed among the saved contacts'

const OPEN_SAVE = makeActionPlan({
  reasoning: 'Save the contact',
  action: { type: 'click', ref: 'e3' },
  stepComplete: false,
})

function report(value: string, stepComplete: boolean): ActionPlan {
  return makeActionPlan({
    reasoning: 'Report what the page shows',
    action: { type: 'reportValue', value },
    stepComplete,
  })
}

// A met verdict that cites the report's read.
function citingVerifier(quote: string): Verifier {
  return {
    async verify(step, _before, after, action) {
      const met = metVerification({ step, after, action })
      return {
        verification: {
          ...met,
          conditions: met.conditions.map((condition) => ({
            ...condition,
            citations: [{ source: 'read' as const, quote }],
          })),
        },
      }
    },
  }
}

type Citation = ConditionJudgment['citations'][number]

function requestVerifier(
  cite: (prompt: string, screen: Citation, record?: VerifierStepRecord) => Citation[],
): Verifier {
  return {
    async verify(...args) {
      const [step, before, after, action, shot, , note, predicate, author, evidence, record, mask] =
        args
      const prompt = buildVerificationPrompt(
        step, before, after, action, !!shot, note, predicate, author, evidence, record, mask,
      )
      const verification = metVerification({ step, after, action })
      const [screen] = verification.conditions[0].citations
      expect(screen.source).toBe('final-screen')
      expect(prompt).toContain(screen.quote)
      verification.conditions[0].citations = cite(prompt, screen, record)
      return { verification }
    },
  }
}

function reportLines(prompt: string, count: number): string[] {
  const lines = prompt.split('\n').filter((line) => /^read \d+: reportValue /.test(line))
  expect(lines).toHaveLength(count)
  expect(prompt).toContain(lines.join('\n'))
  return lines
}

function reportVerifier(count: number, joined: boolean): Verifier {
  return requestVerifier((prompt) => {
    const lines = reportLines(prompt, count)
    expect(lines[0]).toContain('[escaped delimiter]')
    const quotes = joined ? [lines.join('\n')] : lines
    return quotes.map((quote) => ({ source: 'read', quote }))
  })
}

async function expectFreshReport(cache: RecordingCache) {
  const saved = cache.sets.map((key) => cache.store.get(key)!)
  expect(saved.map((value) => value.plannedActions[0].type)).toEqual(['fill', 'click'])
  expect(saved.map((value) => value.completesStep)).toEqual([false, false])

  forgetCalls(cache)
  const fresh = 'Ada appears once among the saved contacts'
  const planner = scriptedPlanner([report(fresh, true)])
  const second = await runStep({
    cache,
    screens: reportScreens(),
    planner,
    verifier: citingVerifier(fresh),
  })
  expect(second.status).toBe('passed')
  expect(cache.gets.map((get) => get.hit)).toEqual([true, true, false])
  expect(planner.calls).toBe(1)
  expect(second.evidence!.reportedValue).toEqual({ value: fresh })
}

function storedText(cache: RecordingCache): string {
  return JSON.stringify([...cache.store.values()])
}

describe('a report is never saved or replayed', () => {
  it('a closing report the step does not need is not saved, and the rerun claims completion on the last replayed action', async () => {
    const cache = recordingCache()
    const first = await runStep({
      cache,
      screens: reportScreens(),
      planner: scriptedPlanner([FILL_NAME, OPEN_SAVE, report(REPORT_TEXT, true)]),
    })

    expect(first.status).toBe('passed')
    expect(cache.sets).toHaveLength(2)
    expect(cache.sets.map((key) => cache.store.get(key)!.completesStep)).toEqual([false, true])
    expect(cache.store.get(cache.sets[1])!.plannedActions[0].type).toBe('click')
    for (const value of cache.store.values()) {
      expect(value.plannedActions.map((action) => action.type)).not.toContain('reportValue')
    }
    expect(storedText(cache)).not.toContain(REPORT_TEXT)

    forgetCalls(cache)
    const planner = silentPlanner()
    const second = await runStep({ cache, planner, screens: reportScreens() })

    expect(second.status).toBe('passed')
    expect(planner.calls).toBe(0)
    expect(cache.gets.every((get) => get.hit)).toBe(true)
    expect(second.evidence!.cacheStatus).toBe('hit')
    expect(second.evidence!.reportedValue).toBeUndefined()
  })

  it('a report the verdict cites keeps the saved path from claiming completion, and the rerun reads it live', async () => {
    const cache = recordingCache()
    const first = await runStep({
      cache,
      screens: reportScreens(),
      planner: scriptedPlanner([FILL_NAME, OPEN_SAVE, report(REPORT_TEXT, true)]),
      verifier: citingVerifier(REPORT_TEXT),
    })

    expect(first.status).toBe('passed')
    expect(cache.sets).toHaveLength(2)
    expect(cache.sets.map((key) => cache.store.get(key)!.completesStep)).toEqual([false, false])
    expect(storedText(cache)).not.toContain(REPORT_TEXT)

    forgetCalls(cache)
    const rerunText = 'Ada appears once among the saved contacts'
    const planner = scriptedPlanner([report(rerunText, true)])
    const second = await runStep({
      cache,
      planner,
      screens: reportScreens(),
      verifier: citingVerifier(rerunText),
    })

    expect(second.status).toBe('passed')
    expect(planner.calls).toBe(1)
    expect(cache.gets.map((get) => get.hit)).toEqual([true, true, false])
    expect(second.evidence!.cacheStatus).toBe('miss')
    expect(second.evidence!.reportedValue).toEqual({ value: rerunText })
    expect(storedText(cache)).not.toContain(rerunText)
  })

  it('a report cited as the frame printed it is read live on a rerun', async () => {
    const cache = recordingCache()
    const text = `${REPORT_TEXT} ${APP_OBSERVED_DATA_CLOSE}`
    const quote = escapeAppObservedDataMarkers(`read 3: reportValue "${text}"`)
    const first = await runStep({
      cache,
      screens: reportScreens(),
      planner: scriptedPlanner([FILL_NAME, OPEN_SAVE, report(text, true)]),
      verifier: citingVerifier(quote),
    })

    expect(first.status).toBe('passed')
    expect(first.evidence!.conditionVerdicts!.conditions[0]).toMatchObject({
      verdict: 'met',
      citations: [{ source: 'read', quote, found: true }],
    })
    const saved = cache.sets.map((key) => cache.store.get(key)!)
    expect(saved.map((value) => value.plannedActions[0].type)).toEqual(['fill', 'click'])
    expect(saved.map((value) => value.completesStep)).toEqual([false, false])

    forgetCalls(cache)
    const rerunText = 'Ada appears once among the saved contacts'
    const planner = scriptedPlanner([report(rerunText, true)])
    const second = await runStep({
      cache,
      screens: reportScreens(),
      planner,
      verifier: citingVerifier(rerunText),
    })

    expect(second.status).toBe('passed')
    expect(cache.gets.map((get) => get.hit)).toEqual([true, true, false])
    expect(planner.calls).toBe(1)
    expect(second.evidence!.reportedValue).toEqual({ value: rerunText })
  })

  for (const [label, marker] of [
    ['opening', APP_OBSERVED_DATA_OPEN],
    ['closing', APP_OBSERVED_DATA_CLOSE],
  ]) {
    const text = `Note ${marker}`
    const reports = [report(text, false), report('Ready', true)]

    describe(`the separator is declared (${label} marker)`, () => {
      const secretRedactor = new SecretRedactor(
        SecretStore.fromEnvContent(`BOUNDARY=${SOURCE_PART_MARK}`),
      )

      async function checkReports(joiner?: string) {
        const cache = recordingCache()
        const stop = makeActionPlan({
          reasoning: 'No more reports',
          action: { type: 'delay', ms: 0 },
          stepComplete: false,
          stepFailed: true,
        })
        const separate = joiner === undefined
        const first = await runStep({
          cache,
          screens: reportScreens(),
          extraPorts: { secretRedactor },
          planner: scriptedPlanner([FILL_NAME, OPEN_SAVE, ...reports, stop]),
          verifier: requestVerifier((prompt) => {
            const lines = reportLines(prompt, 2)
            expect(lines[0]).toContain('[escaped delimiter]')
            const quotes = separate ? lines : [lines.join(joiner)]
            return quotes.map((quote) => ({ source: 'read', quote }))
          }),
        })

        const { verdict, guard, citations } = first.evidence!.conditionVerdicts!.conditions[0]
        expect({
          status: first.status,
          verdict,
          guard,
          citations: citations.map(({ source, found }) => ({ source, found })),
          completion: [...cache.store.values()].map((value) => value.completesStep),
        }).toEqual({
          status: separate ? 'passed' : 'failed',
          verdict: separate ? 'met' : 'unverified',
          guard: separate ? undefined : 'citation-missing',
          citations: separate
            ? reports.map(() => ({ source: 'read', found: true }))
            : [{ source: 'read', found: false }],
          completion: separate ? [false, false] : [],
        })

        forgetCalls(cache)
        const fresh = `Updated note ${marker}`
        const live = separate ? [] : [FILL_NAME, OPEN_SAVE]
        const planner = scriptedPlanner([...live, report(fresh, true)])
        const second = await runStep({
          cache,
          screens: reportScreens(),
          extraPorts: { secretRedactor },
          planner,
          verifier: reportVerifier(1, false),
        })
        expect(second.status).toBe('passed')
        expect(planner.calls).toBe(separate ? 1 : 3)
        expect(cache.gets.map((get) => get.hit)).toEqual([separate, separate, false])
        expect(second.evidence!.reportedValue).toEqual({ value: fresh })
      }

      it('rejects reports joined by the replacement and saves no completion', async () => {
        const replacement = secretRedactor.redactString(SOURCE_PART_MARK)
        expect(replacement !== SOURCE_PART_MARK).toBe(true)
        await checkReports(` ${replacement} `)
      })

      it('accepts separately cited reports and reads a new report on replay', async () => {
        await checkReports()
      })

      it('rejects reports joined by a line break and saves no completion', async () => {
        await checkReports('\n')
      })

      it('rejects reports joined by the raw separator and saves no completion', async () => {
        await checkReports(SOURCE_PART_MARK)
      })
    })

    it(`one quote across two reads beside a final screen citation ends the saved path before the first report (${label} marker)`, async () => {
      const cache = recordingCache()
      const first = await runStep({
        cache,
        screens: reportScreens(),
        planner: scriptedPlanner([FILL_NAME, OPEN_SAVE, ...reports]),
        verifier: requestVerifier((prompt, screen) => {
          const lines = reportLines(prompt, 2)
          expect(lines[0]).toContain('[escaped delimiter]')
          return [{ source: 'read', quote: lines.join('\n') }, screen]
        }),
      })

      expect(first.status).toBe('passed')
      expect(first.evidence!.conditionVerdicts!.conditions).toMatchObject([
        {
          quote: STEP,
          verdict: 'met',
          citations: [
            { source: 'read', found: false },
            { source: 'final-screen', found: true },
          ],
        },
      ])
      await expectFreshReport(cache)
    })

    it(`one quote across two reads cannot complete the saved click (${label} marker)`, async () => {
      const cache = recordingCache()
      const stop = makeActionPlan({
        reasoning: 'No more reports',
        action: { type: 'delay', ms: 0 },
        stepComplete: false,
        stepFailed: true,
      })
      const first = await runStep({
        cache,
        screens: reportScreens(),
        planner: scriptedPlanner([FILL_NAME, OPEN_SAVE, ...reports, stop]),
        verifier: reportVerifier(2, true),
      })

      expect({
        status: first.status,
        condition: first.evidence!.conditionVerdicts!.conditions[0],
        completion: [...cache.store.values()].map((value) => value.completesStep),
      }).toMatchObject({
        status: 'failed',
        condition: {
          verdict: 'unverified',
          guard: 'citation-missing',
          citations: [{ source: 'read', found: false }],
        },
        completion: [],
      })
    })

    for (const [kind, plans] of [
      ['one report', [report(text, true)]],
      ['two separately cited reports', reports],
    ] as const) {
      it(`a rerun reports live after ${kind} (${label} marker)`, async () => {
        const cache = recordingCache()
        const first = await runStep({
          cache,
          screens: reportScreens(),
          planner: scriptedPlanner([FILL_NAME, OPEN_SAVE, ...plans]),
          verifier: reportVerifier(plans.length, false),
        })

        expect(first.status).toBe('passed')
        expect(first.evidence!.conditionVerdicts!.conditions[0].citations).toMatchObject(
          plans.map(() => ({ source: 'read', found: true })),
        )
        const saved = cache.sets.map((key) => cache.store.get(key)!)
        expect(saved.map((value) => value.plannedActions[0].type)).toEqual(['fill', 'click'])
        expect(saved.map((value) => value.completesStep)).toEqual([false, false])

        forgetCalls(cache)
        const fresh = `Updated note ${marker}`
        const planner = scriptedPlanner([report(fresh, true)])
        const second = await runStep({
          cache,
          screens: reportScreens(),
          planner,
          verifier: reportVerifier(1, false),
        })
        expect(second.status).toBe('passed')
        expect(cache.gets.map((get) => get.hit)).toEqual([true, true, false])
        expect(planner.calls).toBe(1)
        expect(second.evidence!.reportedValue).toEqual({ value: fresh })
      })
    }
  }

  const missing = { source: 'read', quote: 'No other contacts were listed' } as const
  const foundRead = { source: 'read', found: true } as const
  const foundScreen = { source: 'final-screen', found: true } as const
  const raisedLimits = {
    plannerConfig: { maxActions: 80, maxPlanningTurns: 80, previousStepCount: 0 },
  }

  function expectMet(
    step: Awaited<ReturnType<typeof runStep>>,
    expected: Pick<ConditionCitation, 'source' | 'found'>[],
  ) {
    const { verdict, guard, citations } = step.evidence!.conditionVerdicts!.conditions[0]
    expect(step.status).toBe('passed')
    expect(verdict).toBe('met')
    expect(guard).toBeUndefined()
    expect(citations.map(({ source, found }) => ({ source, found }))).toEqual(expected)
    return citations
  }

  async function replayAfterClick(
    values: string[],
    verifier: Verifier,
    expected: Pick<ConditionCitation, 'source' | 'found'>[],
    extraPorts?: Parameters<typeof runStep>[0]['extraPorts'],
  ) {
    const cache = recordingCache()
    const reports = values.map((value, i) => report(value, i === values.length - 1))
    const first = await runStep({
      cache,
      screens: reportScreens(),
      planner: scriptedPlanner([FILL_NAME, OPEN_SAVE, ...reports]),
      verifier,
      extraPorts,
    })
    const citations = expectMet(first, expected)
    const saved = cache.sets.map((key) => cache.store.get(key)!)
    expect(saved.map((value) => value.plannedActions[0].type)).toEqual(['fill', 'click'])
    expect.soft(saved.map((value) => value.completesStep)).toEqual([false, false])

    forgetCalls(cache)
    const fresh = 'Ada appears once among the saved contacts'
    const planner = scriptedPlanner([report(fresh, true)])
    const second = await runStep({
      cache,
      screens: reportScreens(),
      planner,
      verifier: requestVerifier((_, screen) => [screen]),
      extraPorts,
    })
    expectMet(second, [foundScreen])
    expect.soft(planner.calls).toBe(1)
    expect.soft(second.evidence!.reportedValue?.value === fresh).toBe(true)
    expect.soft(cache.gets.map((get) => get.hit)).toEqual([true, true, false])
    return citations
  }

  for (const [label, marker] of [
    ['opening', APP_OBSERVED_DATA_OPEN],
    ['closing', APP_OBSERVED_DATA_CLOSE],
  ]) {
    describe(`when spaces in a report fold into a declared value (${label} marker)`, () => {
      const declaration = 'orchid lagoon'
      const text = `orchid  lagoon ${marker}`
      const redactorFor = (value: string) =>
        new SecretRedactor(SecretStore.fromEnvContent(`NOTE=${value}`))
      const secretRedactor = redactorFor(declaration)

      function citeFirst(count: number, prefix = false) {
        return requestVerifier((prompt) => {
          const [line] = reportLines(prompt, count)
          expect(line.includes(escapeAppObservedDataMarkers(text))).toBe(true)
          return [{ source: 'read', quote: prefix ? line.split(' ').slice(0, 3).join(' ') : line }]
        })
      }

      it('reads the report live when the declaration is unrelated', async () => {
        await replayAfterClick([text], citeFirst(1), [foundRead], {
          secretRedactor: redactorFor('peony meadow'),
        })
      })

      it('reads the report live when the first three words of its line are cited', async () => {
        await replayAfterClick([text], citeFirst(1, true), [foundRead], { secretRedactor })
      })

      it('reads the only report live when its whole line is cited', async () => {
        await replayAfterClick([text], citeFirst(1), [foundRead], { secretRedactor })
      })

      it('reads the first of two reports live when its whole line is cited', async () => {
        await replayAfterClick([text, 'Ready'], citeFirst(2), [foundRead], { secretRedactor })
      })

      it('reads both reports live when each holds the replacement and is cited', async () => {
        const replacement = secretRedactor.redactString(declaration)
        expect(replacement !== declaration).toBe(true)
        const values = [`First ${replacement} ${marker}`, `Last ${replacement} ${marker}`]
        await replayAfterClick(values, reportVerifier(2, false), [foundRead, foundRead], {
          secretRedactor,
        })
      })
    })

    async function checkEleventh(found: boolean) {
      const verifier = requestVerifier((prompt, screen) => {
        const [quote] = reportLines(prompt, 1)
        return [...Array<Citation>(10).fill(screen), found ? { source: 'read', quote } : missing]
      })
      // The eleventh citation is available only on the judge's in-memory answer.
      const judge = vi.spyOn(conditions, 'judgeConditions')
      try {
        await replayAfterClick([`Note ${marker}`], verifier, Array(10).fill(foundScreen))
        const { citations } = judge.mock.results[0].value.cited[0]
        expect(citations[10]).toMatchObject({ source: 'read', found })
      } finally {
        judge.mockRestore()
      }
    }

    it(
      `a missing read past the tenth citation requires a live report (${label} marker)`,
      () => checkEleventh(false),
    )

    it(`a report past the tenth citation is read live (${label} marker)`, async () => {
      await checkEleventh(true)
    })

    it(`a missing tenth citation requires a live report (${label} marker)`, async () => {
      const verifier = requestVerifier((_, screen) => [...Array<Citation>(9).fill(screen), missing])
      await replayAfterClick(
        [`Note ${marker}`],
        verifier,
        [...Array(9).fill(foundScreen), { source: 'read', found: false }],
      )
    })

    it(`citing the same value stops replay at the first report (${label} marker)`, async () => {
      const value = `Saved contact ${marker}`
      const cache = recordingCache()
      const first = await runStep({
        cache,
        screens: reportScreens(),
        planner: scriptedPlanner([FILL_NAME, report(value, false), OPEN_SAVE, report(value, true)]),
        verifier: requestVerifier((prompt) => {
          const [before, after] = reportLines(prompt, 2)
          const quote = before.split('"')[1]
          expect(quote).toBe(escapeAppObservedDataMarkers(value))
          expect(after).toContain(quote)
          return [{ source: 'read', quote }]
        }),
      })
      expectMet(first, [foundRead])
      const held = cache.sets.map((key) => cache.store.get(key)!)
      expect(held.map((entry) => entry.plannedActions[0].type)).toEqual(['fill'])
      expect(held.map((entry) => entry.completesStep)).toEqual([false])

      forgetCalls(cache)
      const fresh = 'The saved list includes Ada'
      const planner = scriptedPlanner([
        report('Name entered', false),
        OPEN_SAVE,
        report(fresh, true),
      ])
      const second = await runStep({
        cache,
        screens: reportScreens(),
        planner,
        verifier: requestVerifier((_, screen) => [screen]),
      })
      expectMet(second, [foundScreen])
      expect(cache.gets.map((get) => get.hit)).toEqual([true, false, false, false])
      expect(planner.calls).toBe(3)
      expect(second.evidence!.reportedValue).toEqual({ value: fresh })
    })

    const notes = Array.from({ length: 52 }, (_, i) => `Note ${i + 1} ${marker}`)

    it(`the fiftieth report can be cited and is read live (${label} marker)`, async () => {
      const verifier = requestVerifier((prompt) => {
        const quote = reportLines(prompt, 50)[49]
        expect(quote).toContain(escapeAppObservedDataMarkers(notes[49]))
        return [{ source: 'read', quote }]
      })
      await replayAfterClick(notes, verifier, [foundRead], raisedLimits)
    })

    it(`an omitted report cannot supply its own citation (${label} marker)`, async () => {
      const verifier = requestVerifier((prompt, screen, record) => {
        reportLines(prompt, 50)
        const quote = escapeAppObservedDataMarkers(readLine(record!.reads[51]))
        expect(quote).toContain(escapeAppObservedDataMarkers(notes[51]))
        expect(prompt).not.toContain(quote)
        return [{ source: 'read', quote }, screen]
      })
      await replayAfterClick(
        notes,
        verifier,
        [{ source: 'read', found: false }, foundScreen],
        raisedLimits,
      )
    })

    it(`a report past the cap shares a citation with a shown check (${label} marker)`, async () => {
      const title = `Contacts ${marker}`
      const check = makeActionPlan({
        action: { type: 'assertValue', expr: 'document.title', op: 'equals', expected: title },
        stepComplete: false,
      })
      const [blank, named, saved] = reportScreens()
      const adapter = () =>
        adapterOver(
          [blank, named, named, saved],
          [{ success: true }, { success: true, data: title }],
        )
      const cache = recordingCache()
      const reports = Array.from({ length: 51 }, (_, i) => report(`Note ${i}`, false))
      const first = await runStep({
        cache,
        adapter: adapter(),
        extraPorts: raisedLimits,
        planner: scriptedPlanner([FILL_NAME, check, ...reports, OPEN_SAVE, report(title, true)]),
        verifier: requestVerifier((prompt) => {
          const line = prompt.split('\n').find((line) => /^read \d+: assertValue /.test(line))!
          const quote = line.split('"')[1]
          expect(quote).toBe(escapeAppObservedDataMarkers(title))
          expect(line).toContain(': passed')
          expect(prompt).toContain('… 3 more reads omitted …')
          return [{ source: 'read', quote }]
        }),
      })
      expectMet(first, [foundRead])
      const held = cache.sets.map((key) => cache.store.get(key)!)
      const actions = ['fill', 'assertValue', 'click']
      expect(held.map((value) => value.plannedActions[0].type)).toEqual(actions)
      expect(held.map((value) => value.completesStep)).toEqual([false, false, false])

      forgetCalls(cache)
      const fresh = 'The saved list includes Ada'
      const planner = scriptedPlanner([report(fresh, true)])
      const rerun = adapter()
      const second = await runStep({
        cache,
        adapter: rerun,
        extraPorts: raisedLimits,
        planner,
        verifier: requestVerifier((_, screen) => [screen]),
      })
      expectMet(second, [foundScreen])
      expect(rerun.executed.map((action) => action.type)).toEqual(actions)
      expect(cache.gets.map((get) => get.hit)).toEqual([true, true, true, false])
      expect(planner.calls).toBe(1)
      expect(second.evidence!.reportedValue).toEqual({ value: fresh })
    })
  }

  it('a report line longer than the recorded length is cited whole and read live', async () => {
    const verifier = requestVerifier((prompt) => {
      const [quote] = reportLines(prompt, 1)
      expect(quote).toHaveLength(320)
      return [{ source: 'read', quote }]
    })
    const [recorded] = await replayAfterClick(
      [APP_OBSERVED_DATA_CLOSE + 'x'.repeat(320)],
      verifier,
      [foundRead],
    )
    expect(recorded.quote).toHaveLength(300)
    expect(recorded.quote.endsWith('…')).toBe(true)
  })

  it('a report line shorter than the recorded length is kept whole and read live', async () => {
    let line: string | undefined
    const verifier = requestVerifier((prompt) => {
      const [quote] = reportLines(prompt, 1)
      expect(quote).toHaveLength(273)
      line = quote
      return [{ source: 'read', quote }]
    })
    const [recorded] = await replayAfterClick(
      [APP_OBSERVED_DATA_OPEN + 'x'.repeat(320)],
      verifier,
      [foundRead],
    )
    expect(recorded.quote).toBe(line)
  })

  it(
    'with more reads than the request shows, citing the omission line requires a live report',
    async () => {
      const verifier = requestVerifier((prompt) => {
        reportLines(prompt, 50)
        const quote = prompt.split('\n').find((line) => line.includes('more reads omitted'))!
        expect(quote).toBe('… 2 more reads omitted …')
        return [{ source: 'read', quote }]
      })
      const values = Array.from({ length: 52 }, (_, i) => `Note ${i + 1}`)
      await replayAfterClick(values, verifier, [foundRead], raisedLimits)
    },
  )

  it('a missing read beside a final screen citation ends the saved path before the first report', async () => {
    const cache = recordingCache()
    const first = await runStep({
      cache,
      screens: reportScreens(),
      planner: scriptedPlanner([FILL_NAME, OPEN_SAVE, report(REPORT_TEXT, true)]),
      verifier: requestVerifier((_, screen) => [missing, screen]),
    })

    expect(first.status).toBe('passed')
    expect(first.evidence!.conditionVerdicts!.conditions[0].citations).toMatchObject([
      { ...missing, found: false },
      { source: 'final-screen', found: true },
    ])
    await expectFreshReport(cache)
  })

  it('a missing read beside a cited closing report ends the saved path before the first report', async () => {
    const cache = recordingCache()
    const first = await runStep({
      cache,
      screens: reportScreens(),
      planner: scriptedPlanner([
        FILL_NAME,
        report('Ada is entered', false),
        OPEN_SAVE,
        report(REPORT_TEXT, true),
      ]),
      verifier: requestVerifier((prompt) => [
        missing,
        { source: 'read', quote: reportLines(prompt, 2)[1] },
      ]),
    })

    expect(first.status).toBe('passed')
    expect(first.evidence!.conditionVerdicts!.conditions[0].citations).toMatchObject([
      { ...missing, found: false },
      { source: 'read', found: true },
    ])
    const saved = cache.sets.map((key) => cache.store.get(key)!)
    expect(saved.map((value) => value.plannedActions[0].type)).toEqual(['fill'])
    expect(saved[0].completesStep).toBe(false)

    forgetCalls(cache)
    const fresh = 'The new contact is listed'
    const planner = scriptedPlanner([report('Name entered', false), OPEN_SAVE, report(fresh, true)])
    const second = await runStep({ cache, planner, screens: reportScreens() })
    expect(second.status).toBe('passed')
    expect(cache.gets.map((get) => get.hit)).toEqual([true, false, false, false])
    expect(planner.calls).toBe(3)
    expect(second.evidence!.reportedValue).toEqual({ value: fresh })
  })

  for (const [title, source, plans] of [
    ['a missing read in a step without a report', 'read', [FILL_NAME, CLICK_SAVE]],
    [
      'a missing action beside a closing report',
      'action',
      [FILL_NAME, OPEN_SAVE, report(REPORT_TEXT, true)],
    ],
  ] as const) {
    it(`${title} leaves the completion claim on the click`, async () => {
      const cache = recordingCache()
      const first = await runStep({
        cache,
        screens: reportScreens(),
        planner: scriptedPlanner([...plans]),
        verifier: requestVerifier((_, screen) => [{ source, quote: missing.quote }, screen]),
      })

      expect(first.status).toBe('passed')
      expect(first.evidence!.conditionVerdicts!.conditions[0].citations).toMatchObject([
        { source, found: false },
        { source: 'final-screen', found: true },
      ])
      const saved = cache.sets.map((key) => cache.store.get(key)!)
      expect(saved.map((value) => value.plannedActions[0].type)).toEqual(['fill', 'click'])
      expect(saved.map((value) => value.completesStep)).toEqual([false, true])

      forgetCalls(cache)
      const planner = silentPlanner()
      const second = await runStep({ cache, planner, screens: reportScreens() })
      expect(second.status).toBe('passed')
      expect(cache.gets.map((get) => get.hit)).toEqual([true, true])
      expect(planner.calls).toBe(0)
    })
  }

  it('citing a whole notEquals read with its expectation ends the saved path before the first report', async () => {
    const cache = recordingCache()
    const checkTitle = makeActionPlan({
      action: { type: 'assertValue', expr: 'document.title', op: 'notEquals', expected: 'Draft' },
      stepComplete: false,
    })
    const [blank, named, saved] = reportScreens()
    const adapter = () =>
      adapterOver(
        [blank, named, named, saved],
        [{ success: true }, { success: true, data: 'Contacts' }],
      )
    const first = await runStep({
      cache,
      adapter: adapter(),
      planner: scriptedPlanner([FILL_NAME, checkTitle, OPEN_SAVE, report(REPORT_TEXT, true)]),
      verifier: requestVerifier((prompt, screen) => {
        const line = prompt.split('\n').find((line) => /^read \d+: assertValue /.test(line))
        expect(line).toContain('expr notEquals "Draft": passed (read "Contacts")')
        return [{ source: 'read', quote: line! }, screen]
      }),
    })

    expect(first.status).toBe('passed')
    expect(first.evidence!.conditionVerdicts!.conditions[0].citations).toMatchObject([
      { source: 'read', found: false },
      { source: 'final-screen', found: true },
    ])
    const held = cache.sets.map((key) => cache.store.get(key)!)
    expect(held.map((value) => value.plannedActions[0].type)).toEqual([
      'fill',
      'assertValue',
      'click',
    ])
    expect(held.map((value) => value.completesStep)).toEqual([false, false, false])

    forgetCalls(cache)
    const fresh = 'The saved list includes Ada'
    const planner = scriptedPlanner([report(fresh, true)])
    const rerun = adapter()
    const second = await runStep({ cache, planner, adapter: rerun })
    expect(second.status).toBe('passed')
    expect(rerun.executed.map((action) => action.type)).toEqual(['fill', 'assertValue', 'click'])
    expect(cache.gets.map((get) => get.hit)).toEqual([true, true, true, false])
    expect(planner.calls).toBe(1)
    expect(second.evidence!.reportedValue).toEqual({ value: fresh })
  })

  it('a closing report after an action that cannot replay moves no completion claim', async () => {
    const cache = recordingCache()
    const tap = makeActionPlan({
      reasoning: 'Tap the save area',
      action: { type: 'tapCoordinate', x: 195, y: 262 },
      stepComplete: false,
    })
    const first = await runStep({
      cache,
      screens: reportScreens(),
      planner: scriptedPlanner([FILL_NAME, tap, report(REPORT_TEXT, true)]),
    })

    expect(first.status).toBe('passed')
    expect(cache.sets).toHaveLength(1)
    expect(cache.store.get(cache.sets[0])!.completesStep).toBe(false)
  })

  it('a cited report in the middle of a step ends the saved path before it', async () => {
    const cache = recordingCache()
    const first = await runStep({
      cache,
      screens: reportScreens(),
      planner: scriptedPlanner([FILL_NAME, report(REPORT_TEXT, false), CLICK_SAVE]),
      verifier: citingVerifier(REPORT_TEXT),
    })

    expect(first.status).toBe('passed')
    expect(cache.sets).toHaveLength(1)
    expect(cache.store.get(cache.sets[0])!.plannedActions[0].type).toBe('fill')
    expect(cache.store.get(cache.sets[0])!.completesStep).toBe(false)
    expect(storedText(cache)).not.toContain(REPORT_TEXT)
  })
})

function signupScreens(): ScreenState[] {
  return [
    screen('https://signup.test/new', [
      el('e1', 'textbox', 'Username', 120),
      el('e2', 'button', 'Register', 180),
    ]),
    screen('https://signup.test/new', [
      el('e1', 'textbox', 'Username', 120, 'filled'),
      el('e2', 'button', 'Register', 180),
    ]),
    screen('https://signup.test/welcome', [el('e1', 'heading', 'Welcome', 80)]),
  ]
}

function typeUsername(text: string): ActionPlan {
  return makeActionPlan({
    reasoning: 'Type the username',
    action: { type: 'fill', ref: 'e1', text },
    stepComplete: false,
  })
}

const REGISTER = makeActionPlan({
  reasoning: 'Register the account',
  action: { type: 'click', ref: 'e2' },
  stepComplete: true,
})

describe('a value the run produced is never replayed', () => {
  it('a typed value minted in the step is not saved, and the rerun types the value it mints itself', async () => {
    const mint = makeActionPlan({
      reasoning: 'Make a unique username',
      action: { type: 'uniqueValue', prefix: 'user-' },
      stepComplete: false,
    })
    const cache = recordingCache()
    const first = await runStep({
      cache,
      screens: signupScreens(),
      planner: scriptedPlanner([mint, typeUsername('user-first'), REGISTER]),
      extraPorts: { uniqueValueGenerator: () => 'first' },
    })

    expect(first.status).toBe('passed')
    expect(cache.sets).toHaveLength(2)
    expect(storedText(cache)).not.toContain('user-first')

    forgetCalls(cache)
    const adapter = adapterOver(signupScreens())
    const planner = scriptedPlanner([typeUsername('user-second')])
    const second = await runStep({
      cache,
      planner,
      adapter,
      extraPorts: { uniqueValueGenerator: () => 'second' },
    })

    expect(second.status).toBe('passed')
    expect(cache.gets.map((get) => get.hit)).toEqual([true, false, true])
    expect(planner.calls).toBe(1)
    expect(adapter.executed.map((action) => (action as { text?: string }).text)).toEqual([
      'user-second',
      undefined,
    ])
  })

  it('a typed value an earlier step left in working memory is not saved', async () => {
    const workingMemory = new WorkingMemoryStore()
    workingMemory.capture([
      { key: 'orderNumber', value: 'A-1042', kind: 'extracted-value', provenance: 'toolResult' },
    ])
    const cache = recordingCache()
    const first = await runStep({
      cache,
      screens: signupScreens(),
      planner: scriptedPlanner([typeUsername('A-1042'), REGISTER]),
      extraPorts: { workingMemory },
    })

    expect(first.status).toBe('passed')
    expect(cache.sets).toHaveLength(1)
    expect(cache.store.get(cache.sets[0])!.plannedActions[0].type).toBe('click')
    expect(storedText(cache)).not.toContain('A-1042')
  })

  it('a typed value the step reported is not saved', async () => {
    const cache = recordingCache()
    const first = await runStep({
      cache,
      screens: signupScreens(),
      planner: scriptedPlanner([report('A-1042', false), typeUsername('A-1042'), REGISTER]),
    })

    expect(first.status).toBe('passed')
    expect(cache.sets).toHaveLength(1)
    expect(cache.store.get(cache.sets[0])!.plannedActions[0].type).toBe('click')
    expect(storedText(cache)).not.toContain('A-1042')
  })
})

describe('a cache that cannot be written does not fail the step', () => {
  it('a passing step whose saved path cannot be written still passes with its evidence', async () => {
    const cache = recordingCache()
    cache.set = async () => {
      throw new Error('EACCES: permission denied')
    }
    const step = await runStep({
      cache,
      planner: scriptedPlanner([FILL_NAME, FILL_EMAIL, CLICK_SAVE]),
    })

    expect(step.status).toBe('passed')
    expect(step.evidence).toBeDefined()
  })

  it('a rejected replay whose entries cannot be invalidated still repairs and passes', async () => {
    const cache = recordingCache()
    await runStep({ cache, planner: scriptedPlanner([FILL_NAME, FILL_EMAIL, CLICK_SAVE]) })
    forgetCalls(cache)
    cache.invalidate = async () => {
      throw new Error('ENOSPC: no space left on device')
    }
    const step = await runStep({
      cache,
      planner: scriptedPlanner([
        makeActionPlan({
          reasoning: 'Open the saved contact',
          action: { type: 'click', ref: 'e1' },
          stepComplete: true,
        }),
      ]),
      verifier: makeVerifier([
        { success: false, reasoning: 'The saved contact is not shown' },
        { success: true, reasoning: 'The contact is saved' },
      ]),
    })

    expect(step.status).toBe('passed')
    expect(step.evidence!.selfHeal).toBeDefined()
  })
})
