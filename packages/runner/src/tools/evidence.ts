import type { Build } from '@vostride/protocol/base'
import { ofCommand, type Read } from '@vostride/protocol/cases'
import type { PlayedStep, Reading, Run } from '@vostride/protocol/facts'
import type { Job, ToolCall } from '@vostride/protocol/session'
import { pageText, type Page } from '../sources.ts'

export type Input<Name extends ToolCall['name']> = Extract<ToolCall, { name: Name }>['input']
export type Facts = Pick<Run, 'expectations' | 'exclusions' | 'recordings' | 'attempts' | 'readings' |
  'gaps' | 'cases' | 'validations' | 'replacements' | 'accepted' | 'decisions'>
export type Shown = Extract<Job, { mode: 'coverage' }>['attempts'][number]
export type Measured = { reading: Reading, selector: Read, at: number }

// Only correctable input errors go back to the reader. A lost worker or failed write ends the call.
export class Refusal extends Error {}

export function requireProof(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Refusal(message)
}

export async function fromSource<T>(read: () => Promise<T> | T, intro = '') {
  try {
    return await read()
  } catch (cause) {
    throw new Refusal(intro + (cause as Error).message, { cause })
  }
}

export function surface(selector: Read) {
  if ('read' in selector) return 'extension'
  if (ofCommand(selector)) return 'command'
  if ('file' in selector) return 'file'
  if ('result' in selector && (selector.field === 'status' || selector.field === 'body')) return 'api'
  return 'page'
}

export function refused({ result }: PlayedStep) {
  return result.outcome !== 'done' || result.form?.outcome === 'refused' || (result.status ?? result.after?.status ?? 0) >= 400
}

type Journey = { build: Build, steps: PlayedStep[] }
function page(journey: Journey, as: string, number: number | undefined, text: string, shown?: string): Page | undefined {
  const { build, steps } = journey
  if (build === 'failing') return
  const played = steps.find(s => s.number === number)
  const action = build === 'before' && played && !refused(played) && played.step && 'name' in played.step &&
    played.step.as === as ? played : undefined
  return { build, as, text, shown, action }
}

export function lookPage(journey: Journey, look: NonNullable<Shown['looks']>[number], shown?: string) {
  return page(journey, look.as, look.step, pageText(look.result.text), shown === undefined ? undefined : pageText(shown))
}

export function readPage(journey: Journey, reading: Shown['readings'][number], selector?: Read) {
  if (reading.state !== 'read' || !reading.place.startsWith('/') || selector && surface(selector) !== 'page') return
  const value: unknown = JSON.parse(reading.value)
  const lines = Array.isArray(value) ? value : [value]
  if (lines.every(line => typeof line === 'string')) return page(journey, reading.person, reading.step, lines.join('\n'))
}

export function observation(reading: Reading) {
  const { kept, scan, attempt, expectation, after, ...details } = reading
  if (details.state !== 'read') return details
  // Keep JSON numbers exact even when a response contains an integer too large for Number.
  const value: unknown = JSON.parse(details.value, (_, v, context) => typeof v === 'number' ? JSON.rawJSON(context.source!) : v)
  return { ...details, value }
}
