import type { Recipe } from '@vostride/protocol/base'
import { bindings, declaredNames, fieldsOf, missingSignIn, ofCommand, readInControl, type Check, type Read, type Recording, type Step } from '@vostride/protocol/cases'
import type { Reading, StepResult, Trial } from '@vostride/protocol/worker'

export const noCommands = 'This version can’t run a command yet.'

export function needsCommand({ steps, control }: Pick<Recording, 'steps' | 'control'>) {
  return steps.some(s => s.do === 'run') || !!control && 'step' in control && control.step.do === 'run'
}

// A control still cites the numbers of the original recording, including after an omission.
export function sequence(recipe: Recipe, recording: Pick<Recording, 'steps' | 'values' | 'control'> | undefined, control: Trial['control']) {
  const alternative = recording?.control
  const substitute = control === 'as another person' && alternative && 'as' in alternative ? alternative.as : undefined
  const replacement = control === 'with another step' && alternative && 'step' in alternative ? alternative : undefined
  const steps = recording?.steps ?? []
  const omission = control === 'without the deciding step'
    ? steps.findIndex(s => 'deciding' in s && s.deciding) + 1 : 0
  const values = recording?.values
  const params = bindings({
    values, steps: replacement ? steps.with(replacement.number - 1, replacement.step) : steps,
  }, recipe.startData, declaredNames({ values, steps }))
  const results = new Map<string, { as: string, tab: string, do: Step['do'], number: number }>()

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
    startsBefore: steps.some(s => s.do === 'update') || replacement?.step.do === 'update',
    *actions() {
      for (const [i, step] of steps.entries()) {
        if (i + 1 !== omission) yield replacement?.number === i + 1 ? replacement.step : step
      }
    },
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
    record(action: Exclude<Step, { do: 'run' }>, result: StepResult, number: number) {
      if (result.outcome !== 'done') return
      if (result.made && !(action.do === 'click' && action.makes)) throw new Error('Unexpected creation')
      params.record(action, result)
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
