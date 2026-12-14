import { structureOf } from '../grounding/structure.js'
import { stateTreeLines } from '../screen-builder.js'
import { redactSecretValue, type SecretRedactorPort } from '../secrets.js'
import type { CtrlObservation } from '../session/status.js'
import { loadedOf, type CtrlCoverage } from './coverage.js'

export interface CtrlReadRequest {
  observationId: string
  ref?: string
  run?: string
  secretRedactor?: SecretRedactorPort
}

export type CtrlReadResult =
  | {
      kind: 'read'
      of: 'subtree' | 'run'
      lines: readonly string[]
      tree: string
      coverage: CtrlCoverage
    }
  | {
      kind: 'refused'
      reason: 'observation-not-retained' | 'request-invalid' | 'ref-not-found' | 'run-not-found'
      sentence: string
    }

type Observation = Pick<
  CtrlObservation,
  'id' | 'capturedAt' | 'state' | 'fullTree' | 'frames' | 'loaded' | 'notLoaded'
>

function runRange(handle: string, size: number) {
  const match = /^r(0|[1-9]\d*)-(0|[1-9]\d*)$/.exec(handle)
  if (!match) return undefined
  const first = Number(match[1])
  const last = Number(match[2])
  if (first > last || last >= size) return undefined
  return { first, last }
}

export function read(
  observation: Observation,
  { ref, run, secretRedactor }: CtrlReadRequest,
  latest: boolean,
): CtrlReadResult {
  const { id, capturedAt, state } = observation
  const { elements } = state
  let includes: (index: number) => boolean
  let searched: CtrlCoverage['searched']
  let loading: Pick<CtrlCoverage, 'loaded' | 'notLoaded'>

  if (ref !== undefined && run === undefined) {
    const index = elements.findIndex((element) => element.ref === ref)
    if (index === -1) {
      const named = redactSecretValue(ref, secretRedactor)
      const source = redactSecretValue(id, secretRedactor)
      return {
        kind: 'refused',
        reason: 'ref-not-found',
        sentence: `Ref ${named} is not in observation ${source}. Nothing was read.`,
      }
    }
    const root = elements[index]
    const structure = structureOf(elements)
    includes = (i) => i === index || structure.ancestorsOf(elements[i]).includes(root)
    const { role, name } = root
    searched = { scope: 'element', at: { role, ...(name ? { name } : {}), ref, index } }
    loading = loadedOf(observation, index)
  } else if (run !== undefined && ref === undefined) {
    const range = runRange(run, elements.length)
    if (!range) {
      const named = redactSecretValue(run, secretRedactor)
      const source = redactSecretValue(id, secretRedactor)
      return {
        kind: 'refused',
        reason: 'run-not-found',
        sentence: `Run ${named} is not a run of observation ${source}. Nothing was read.`,
      }
    }
    includes = (i) => i >= range.first && i <= range.last
    searched = { scope: 'run', handle: run }
    loading = { loaded: observation.loaded, notLoaded: observation.notLoaded ?? [] }
  } else {
    return {
      kind: 'refused',
      reason: 'request-invalid',
      sentence: 'A read takes a ref or a run, not both. Nothing was read.',
    }
  }

  const lines = stateTreeLines(state).lines
    .filter((line) => {
      if (line.kind === 'element') return includes(line.index)
      if (line.owner !== undefined) return includes(line.owner)
      // Unowned text collapses only when both its neighbours belong to this run.
      const { before } = line
      return run !== undefined && before !== undefined && includes(before - 1) && includes(before)
    })
    .map((line) => line.text)

  return {
    kind: 'read',
    of: searched.scope === 'run' ? 'run' : 'subtree',
    lines,
    tree: lines.join('\n'),
    coverage: {
      observation: { id, capturedAt, latest },
      searched,
      notSearched: [],
      ...loading,
    },
  }
}
