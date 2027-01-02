import { expect, test } from 'vitest'
import type { Recording } from '@vostride/protocol/cases'
import type { StepResult, Trace } from '@vostride/protocol/facts'
import { publicRecording } from './inputs.ts'
import { steps } from './report/steps.ts'

const as = 'Rae'
const recording: Recording = {
  version: 1, expectation: 'order', ifBroken: 'The order loses its reference',
  steps: [{ as, do: 'open', path: '/' }, { as, do: 'type', role: 'textbox', name: 'Reference', text: 'Elm' }],
  readings: { summary: { as, role: 'status' } }, checks: [{ id: 'kept', reading: 'summary', says: 'Reference added' }],
}

function attempt(build: 'before' | 'after', result: StepResult): Trace {
  return {
    id: build, build, purpose: build === 'before' ? 'before' : 'first', expectation: 'order', check: 'kept',
    steps: [{ number: 1, result: { outcome: 'done' } }, { number: 2, result }], readings: [],
  }
}

const typed = attempt('after', { outcome: 'done', visibleInput: true })
const absent = attempt('before', { outcome: 'not sent', because: 'No matching field.' })

test('the report shows what was typed into a field missing from the old build', () => {
  for (const attempts of [[typed, absent], [absent, typed]]) {
    const shown = publicRecording(recording, attempts, {})
    expect(steps(shown, typed, [])).toContain('2. Rae types “Elm” into textbox “Reference”')
  }
})

test('a missing field alone, a hidden field or an uncertain result keeps the input private', () => {
  const hidden = attempt('before', { outcome: 'done' })
  const uncertain = attempt('before', { outcome: 'unknown', because: 'The page closed during the action.' })
  for (const attempts of [[absent], [typed, hidden], [uncertain, typed]]) {
    expect(publicRecording(recording, attempts, {}).steps[1]).toMatchObject({ text: '[private]' })
  }
})
