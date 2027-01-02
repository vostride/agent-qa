import { setTimeout } from 'node:timers/promises'
import { compare, compareCheck, wantsValue } from '@vostride/answers/compare'
import { ofExtension, readingKeys, type Check, type Example, type Expected, type ExtensionRead, type ExtensionStep } from '@vostride/protocol/cases'
import { read, step, type Answer, type Value } from '@vostride/protocol/extension'
import { Reading, type StepResult } from '@vostride/protocol/worker'
import { elapsedMs } from '../clock.ts'
import type { Evidence } from '../extensions/callbacks.ts'
import type { Services } from '../extensions/services.ts'
import { DockerError } from '../rooms/docker.ts'

type Facts = Pick<Reading, 'id' | 'expectation' | 'check' | 'attempt' | 'build'>

class NotThere extends Error {}

function select({ read: part, column }: ExtensionRead, answer: Answer, hide: ReturnType<Services['hide']>, equals: Expected[]) {
  // A check can name the columns or give cells in the order of the selected columns or the first row.
  const first = Array.isArray(answer) && answer[0]
  const columns = column ? [column].flat() : first && typeof first === 'object' ? Object.keys(first) : []
  const visible = new Map<string | undefined, Set<string>>()
  function show(name: string | undefined, value: Expected) {
    if (typeof value === 'string') visible.getOrInsertComputed(name, () => new Set<string>()).add(value)
  }
  for (const row of equals) {
    if (typeof row === 'string') show(columns[0], row)
    else if (Array.isArray(row)) row.forEach((value, index) => show(columns[index], value))
    else if (row) for (const [key, value] of Object.entries(row)) show(key, value)
  }
  // Mask echoed inputs before turning numbers and booleans into text.
  const text = (value: Value | undefined, name?: string) =>
    typeof value === 'string' ? hide(value, visible.get(name)?.has(value)) : String(value ?? '')
  if (!Array.isArray(answer)) {
    if (column) throw new Error(`“${part}” returns one value and no columns.`)
    return text(answer)
  }
  const all: (Value | Record<string, Value | undefined>)[] = answer
  if (!column) return all.map(row => row && typeof row === 'object' ? Object.fromEntries(Object.entries(row).map(([key, value]) => [key, text(value, key)])) : text(row))
  const rows = all.filter(row => row !== null && typeof row === 'object')
  if (rows.length < all.length) throw new Error(`“${part}” returns no columns.`)
  // A field that the app no longer sends is missing in every row. That counts if the old build sends it, and else the name is wrong.
  const lost = columns.find(name => !rows.some(row => Object.hasOwn(row, name)))
  if (rows.length && lost) {
    const names = new Set(rows.flatMap(row => Object.keys(row)))
    throw new NotThere(`“${part}” returns no column “${lost}”, only ${[...names].join(', ') || 'empty rows'}.`)
  }
  return rows.map(row => {
    // An absent field is distinct from a field containing null, which is read as empty text.
    const values = columns.map(name => Object.hasOwn(row, name) ? text(row[name], name) : null)
    return values.length === 1 ? values[0] : values
  })
}

const split = (part: string) => part.split(' ') as [string, string]

export function usedBy({ steps, readings, control }: Example) {
  const actions = control && 'step' in control ? [...steps, control.step] : steps
  const names = new Set(actions.filter(ofExtension).map(s => split(s.do)[0]))
  for (const item of Object.values(readings)) if ('read' in item) names.add(split(item.read)[0])
  return [...names]
}

function call(services: Services | undefined, name: string, evidence?: Evidence) {
  if (!services) throw new Error(`The check uses no extension “${name}”.`)
  return services.call(name, evidence)
}

// One person missing the expected value is normal. Only a complete check can implicate a silent service.
export function expectations(checks: Check[], key: string | undefined, measured: ReadonlyMap<string, Reading>) {
  const expected = checks.flatMap(check => 'says' in check ? [check.says] : [])
  const equals = checks.flatMap<Expected>(check => 'equals' in check ? [check.equals].flat() : [])
  const complete = (check: Check) => readingKeys(check).every(name => name === key || measured.has(name))
  const ready = checks.filter(complete)
  function holds(reply: Reading) {
    return ready.every(check => {
      // A shared reading may have been saved for a different check with its own expected value.
      const values = new Map(readingKeys(check).map(name => {
        const reading = name === key ? reply : measured.get(name)!
        return [name, { ...reading, check: undefined, expected: undefined }]
      }))
      return compareCheck(check, values).result === 'pass'
    })
  }
  // A message can still be on its way to the first of two people, whichever of them gets it.
  const arrived = (check: Check, reply: Reading) =>
    compare(check, { ...reply, check: undefined, expected: undefined }).result === (wantsValue(check) ? 'pass' : 'fail')
  const fits = (reply: Reading) => holds(reply) && checks.every(check => complete(check) || arrived(check, reply))
  return { expected, equals, holds: ready.length ? holds : undefined, fits: checks.length ? fits : undefined }
}

// What the app sends can still be on its way, so ask for five seconds until the value fits.
// A second call can follow the first, so what fits has to fit once more a second later.
export async function readExtension(
  services: Services | undefined, signal: AbortSignal, reading: ExtensionRead, facts: Facts,
  { expected, equals, fits }: ReturnType<typeof expectations>,
) {
  const { read: part, as, with: input = {}, column } = reading
  const [extension, name] = split(part)
  const about = { ...facts, person: as, place: part, record: extension, field: column ? [column].flat() : [name] }
  const late = AbortSignal.timeout(5000)
  let since = 0
  for (let before: string | undefined; ;) {
    const problem = await services?.quiet()
    if (problem) return Reading.parse({ ...about, state: 'not read', reason: problem })
    const started = elapsedMs()
    let reply: Reading
    try {
      const answer = await call(services, extension)(read, { name, input, as })
      const value = JSON.stringify(select(reading, answer, services!.hide(expected), equals))
      reply = Reading.parse({ ...about, state: 'read', value })
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof DockerError) throw error
      reply = Reading.parse({ ...about, state: error instanceof NotThere ? 'not there' : 'not read', reason: (error as Error).message })
    }
    if (reply.state === 'read' && (!fits || fits(reply))) {
      if (fits && before !== undefined) return reply
      // In a visit there is no expected value. A change halfway through starts the second again.
      if (before !== reply.value) {
        if (late.aborted && before !== undefined) {
          return Reading.parse({ ...about, state: 'not read', reason: `“${part}” did not stay the same for a second.` })
        }
        since = elapsedMs()
      } else if (elapsedMs() - since >= 1000) return reply
      before = reply.value
    } else {
      if (late.aborted || !services) return reply
      before = undefined
    }
    // A slow reading can hold the app's database lock for the entire call.
    await setTimeout(Math.max(before !== undefined && fits ? 1000 : 500, Math.ceil(elapsedMs() - started)), undefined, { signal })
  }
}

export async function useExtension(
  services: Services | undefined, signal: AbortSignal, { do: part, as, with: input = {} }: ExtensionStep, evidence: Evidence,
): Promise<StepResult> {
  const [extension, name] = split(part)
  try {
    await call(services, extension, evidence)(step, { name, input, as })
    return { outcome: 'done' }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof DockerError) throw error
    return { outcome: 'unknown', because: (error as Error).message }
  }
}
