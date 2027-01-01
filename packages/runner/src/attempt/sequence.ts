import type { Recipe } from '@vostride/protocol/base'
import {
  Actions, bindings, declaredNames, fieldsOf, groups, missingSignIn, ofCommand, readInControl, sameTab, stepsIn, when,
  type Check, type Read, type Recording, type Step,
} from '@vostride/protocol/cases'
import { groupKind, omittedStep, untimed } from '@vostride/protocol/timing'
import type { Reading, StepResult, Trial } from '@vostride/protocol/worker'

export const noCommands = 'This version can’t run a command yet.'

export function needsCommand({ steps, control }: Pick<Recording, 'steps' | 'control'>) {
  return steps.some(s => s.do === 'run') || !!control && 'step' in control && control.step.do === 'run'
}

// A control still cites the numbers of the original recording, including after an omission.
export function sequence(recipe: Recipe, recording: Pick<Recording, 'steps' | 'values' | 'control'> | undefined, control: Trial['control']) {
  const alternative = recording?.control
  const substitute = control === 'as another person' && alternative && 'as' in alternative ? alternative.as : undefined
  const steps = recording ? stepsIn(recording, control) : []
  const omission = omittedStep(steps, control)
  const values = recording?.values
  const names = declaredNames({ values, steps })
  const params = bindings({ values, steps }, recipe.startData, recording && steps !== recording.steps
    ? names.union(declaredNames(recording)) : names)
  const results = new Map<string, { as: string, tab: string, do: Step['do'], number: number }>()
  const opened = new Map<string, Set<string>>()

  function person<T extends { as: string }>(item: T): T {
    const as = substitute && Object.hasOwn(substitute, item.as) ? substitute[item.as]! : item.as
    const remedy = missingSignIn(recipe, as)
    if (remedy) throw new ReferenceError(remedy)
    return { ...item, as }
  }

  function source(read: Read) {
    if (!('result' in read)) return
    const from = results.get(read.result)
    if (!from || from.as !== read.as || from.tab !== (read.tab ?? 'main') || !fieldsOf(from.do).includes(read.field)) {
      throw new ReferenceError('No matching result “' + read.result + '” in this tab')
    }
    return from.number
  }

  return {
    startsBefore: !!recording?.steps.some(s => s.do === 'update') || steps.some(s => s.do === 'update'),
    actions: () => groups(steps, omission),
    number(previous: number) {
      return previous + (previous + 1 === omission ? 2 : 1)
    },
    step(input: Step) {
      const expanded = params.step(input)
      if (expanded.do === 'run') throw new ReferenceError(noCommands)
      if (!('as' in expanded)) return expanded
      const step = person(expanded)
      if ('result' in step && step.result && results.has(step.result)) throw new ReferenceError('Duplicate result “' + step.result + '”')
      if (step.do === 'wait' && step.reading) {
        step.reading = person(step.reading)
        if (step.reading.as !== step.as || (step.reading.tab ?? 'main') !== (step.tab ?? 'main')) {
          throw new ReferenceError('Wait in the same tab as the reading')
        }
        source(step.reading)
      }
      return step
    },
    group(inputs: Step[]) {
      const parsed = Actions.safeParse(inputs)
      if (!parsed.success) throw new ReferenceError(parsed.error.issues[0]!.message)
      const kind = groupKind(parsed.data)
      if (!kind || !parsed.data.slice(1).every(when)) throw new ReferenceError('Give one complete group of timed actions')
      const actions = parsed.data.map(input => this.step(untimed(input)))
      const first = actions[0]!
      for (const action of actions) {
        if (!('as' in action) || action.do === 'open') continue
        const tab = action.tab ?? 'main'
        if (action.do === 'request' && tab === 'main' || first.do === 'open' && sameTab(first, action)) continue
        if (!opened.get(action.as)?.has(tab)) throw new ReferenceError('Open tab “' + tab + '” as ' + action.as + ' first')
      }
      return { kind, actions }
    },
    record(action: Exclude<Step, { do: 'run' }>, result: StepResult, number: number) {
      if (result.outcome !== 'done') return
      if (result.made && !(action.do === 'click' && action.makes)) throw new Error('Unexpected creation')
      params.record(action, result)
      if (action.do === 'open') opened.getOrInsertComputed(action.as, () => new Set()).add(action.tab ?? 'main')
      if ('result' in action && action.result) {
        results.set(action.result, { as: action.as, tab: action.tab ?? 'main', do: action.do, number })
      }
    },
    read(input: Read) {
      const read = readInControl(params.read(input), alternative, control)
      if (ofCommand(read)) throw new ReferenceError(noCommands)
      const reading = person(read)
      return { reading, step: source(reading) }
    },
    expected: (check: Check) => params.expected(check),
  }
}

export function matches(reply: Reading, selector: Read, trial: Trial, id: string, expectation?: string, check?: string) {
  if (reply.id !== id || reply.person !== selector.as || reply.expectation !== expectation || reply.check !== check ||
    reply.attempt.id !== trial.id || reply.attempt.purpose !== trial.purpose || reply.attempt.control !== trial.control) return false
  if ('column' in selector && selector.column) {
    const columns = [selector.column].flat()
    if (reply.field.length !== columns.length || columns.some((column, i) => column !== reply.field[i])) return false
  }
  if ('file' in selector && reply.state === 'read' && !reply.kept?.some(name => !/\.(?:png|jpe?g|webp)$/i.test(name))) return false
  return true
}
