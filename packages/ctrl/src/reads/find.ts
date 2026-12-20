import type { ElementInfo, NoRefReason, Ref } from '@vostride/agent-qa-schema'
import { resolveNameKey, rungForStatedName, type NameAsShown } from '../grounding/matcher.js'
import { structureOf } from '../grounding/structure.js'
import { valueStrings } from '../mask-observation.js'
import { stateTreeLines, webJson } from '../screen-builder.js'
import { redactSecretValue, type SecretRedactorPort } from '../secrets.js'
import type { CtrlObservation } from '../session/status.js'
import {
  coverageLines,
  loadedOf,
  mayReportAbsent,
  type CtrlCoverage,
  type CtrlNotSearched,
} from './coverage.js'
import { viewportPlacement } from './in-view.js'

export interface CtrlFindQuery {
  observationId: string
  role?: string
  name?: string
  nameAsShown?: NameAsShown
  text?: string
  match?: 'contains' | 'exact'
  within?: { ref: string } | { index: number }
  limit?: number
  secretRedactor?: SecretRedactorPort
}

interface CtrlFindMatch {
  line: string
  containers: readonly string[]
  inViewport: boolean
  index?: number
  ref?: Ref
  noRef?: NoRefReason
  matchedIn: 'name' | 'text' | 'value'
}

type Form = 'role-and-name' | 'role' | 'text'

export type CtrlFindResult =
  | {
      kind: 'found'
      form: Form
      matches: readonly CtrlFindMatch[]
      coverage: CtrlCoverage
      report: readonly string[]
    }
  | {
      kind: 'not-found'
      form: Form
      absent: boolean
      coverage: CtrlCoverage
      report: readonly string[]
    }
  | {
      kind: 'refused'
      reason: 'observation-not-retained' | 'scope-not-found' | 'query-invalid' | 'limit-invalid'
      sentence: string
    }

type Observation = Pick<CtrlObservation, 'id' | 'capturedAt' | 'state' | 'fullTree' | 'frames'>

function label({ role, name }: { role?: string; name?: string }) {
  const words: string[] = []
  if (role !== undefined) words.push(/^[a-z][\w.-]*$/i.test(role) ? role : webJson(role))
  if (name !== undefined) words.push(webJson(name))
  return words.join(' ')
}

function queryLine(query: CtrlFindQuery, searched: CtrlCoverage['searched']) {
  // The observation is already masked. Only the caller's words need redacting for the report.
  const { text, role, name } = redactSecretValue(
    { text: query.text, role: query.role, name: query.name },
    query.secretRedactor,
  )
  const what =
    text !== undefined
      ? `text ${webJson(text)}`
      : `${name === undefined ? 'role ' : ''}${label({ role, name })}`
  const where = searched.scope === 'element' ? `, inside ${label(searched.at)}` : ''
  return `find ${what}${where}`
}

function fold(value: string) {
  return value.toLowerCase().replace(/\s+/g, ' ').trim()
}

function textTest(text: string, match: CtrlFindQuery['match']) {
  if (match === 'exact') return (value?: string) => value === text
  const query = fold(text)
  return (value?: string) => value !== undefined && fold(value).includes(query)
}

function elementTest(
  { role, name, nameAsShown }: CtrlFindQuery,
  elements: readonly ElementInfo[],
  test?: (value?: string) => boolean,
): (element: ElementInfo) => CtrlFindMatch['matchedIn'] | undefined {
  const key = resolveNameKey({ name })
  if (key !== undefined) {
    const named = new Set(rungForStatedName({ role, name }, key, elements, nameAsShown))
    return (element) => (named.has(element) ? 'name' : undefined)
  }
  if (!test) return (element) => (element.role === role ? 'name' : undefined)
  return (element) => {
    if (test(element.name)) return 'name'
    if (test(element.text)) return 'text'
    if (valueStrings(element).some(test)) return 'value'
    return undefined
  }
}

export function find(
  observation: Observation,
  query: CtrlFindQuery,
  latest: boolean,
): CtrlFindResult {
  const { id, capturedAt, state } = observation
  const { elements } = state
  const { role, name, text, within, limit } = query
  const hasDescriptor = role !== undefined || name !== undefined
  if ((text !== undefined) === hasDescriptor) {
    return {
      kind: 'refused',
      reason: 'query-invalid',
      sentence:
        'A find takes a name, a role or a text, and a text takes neither of the others. ' +
        'Nothing was searched.',
    }
  }
  if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
    return {
      kind: 'refused',
      reason: 'limit-invalid',
      sentence: "A find's limit is a whole number above zero. Nothing was searched.",
    }
  }

  const structure = structureOf(elements)
  let searched: CtrlCoverage['searched'] = { scope: 'observation' }
  let scope: Set<ElementInfo> | undefined
  if (within !== undefined) {
    const index =
      'ref' in within
        ? elements.findIndex((element) => element.ref === within.ref)
        : within.index
    const root = elements[index]
    if (!Number.isInteger(index) || !root) {
      const source = redactSecretValue(id, query.secretRedactor)
      return {
        kind: 'refused',
        reason: 'scope-not-found',
        sentence: `The scope names no element of observation ${source}. Nothing was searched.`,
      }
    }
    const { role, name, ref } = root
    searched = {
      scope: 'element',
      at: { role, ...(name ? { name } : {}), ...(ref !== undefined ? { ref } : {}), index },
    }
    scope = new Set(elements.filter((e) => e === root || structure.ancestorsOf(e).includes(root)))
  }

  const form = text !== undefined ? 'text' : name !== undefined ? 'role-and-name' : 'role'
  const testLine = text === undefined ? undefined : textTest(text, query.match)
  const testElement = elementTest(query, scope ? [...scope] : elements, testLine)
  const { lines } = stateTreeLines(state)
  const byIndex = lines.filter((line) => line.kind === 'element').map((line) => line.text)
  const placement = viewportPlacement(observation)
  const matches: CtrlFindMatch[] = []
  const notSearched: CtrlNotSearched[] = []

  for (const line of lines) {
    if (line.kind === 'text' && !testLine) continue
    const index = line.kind === 'element' ? line.index : line.owner
    const element = index === undefined ? undefined : elements[index]
    if (scope && (!element || !scope.has(element))) continue
    if (limit !== undefined && matches.length === limit) {
      notSearched.push({ kind: 'match-limit', limit })
      break
    }

    let matchedIn: CtrlFindMatch['matchedIn'] | undefined
    if (line.kind === 'element') matchedIn = testElement(elements[line.index])
    else if (testLine && line.printed.some(testLine)) matchedIn = 'text'
    if (!matchedIn) continue

    const ancestors = element ? structure.ancestorsOf(element).reverse() : []
    if (line.kind === 'text' && element) ancestors.push(element)
    const match: CtrlFindMatch = {
      line: line.text,
      containers: ancestors.map((parent) => byIndex[structure.indexOf(parent)]),
      inViewport: index === undefined || placement[index] === 'in',
      matchedIn,
    }
    if (line.kind === 'element') {
      const { ref, noRef } = elements[line.index]
      match.index = line.index
      if (ref !== undefined) match.ref = ref
      if (noRef !== undefined) match.noRef = noRef
    }
    matches.push(match)
  }

  const coverage: CtrlCoverage = {
    observation: { id, capturedAt, latest },
    searched,
    notSearched,
    ...loadedOf(observation, searched.scope === 'element' ? searched.at.index : undefined),
  }
  const first = queryLine(query, searched)
  const facts = coverageLines(coverage, webJson)
  if (matches.length) {
    const report = [first, `found ${matches.length}`, ...facts]
    return { kind: 'found', form, matches, coverage, report }
  }
  const absent = mayReportAbsent(coverage)
  const outcome = absent
    ? 'absent: its whole scope was searched and loaded'
    : 'not found in what was searched'
  return { kind: 'not-found', form, absent, coverage, report: [first, outcome, ...facts] }
}
