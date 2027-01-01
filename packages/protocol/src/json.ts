import { z } from 'zod'

const unsafe = (value: number) => Number.isInteger(value) && !Number.isSafeInteger(value)
const needsSource = (value: unknown, source?: string) => typeof value === 'number' && (unsafe(value) || String(value) !== source)

export function parseValue(text: string): JsonValue {
  return JSON.parse(text, (_, value, { source }) => needsSource(value, source) ? JSON.rawJSON(source!) : value)
}

// Only a request body and the reply carried into a repair hold arbitrary JSON.
// Other fields, such as step numbers, still go through their ordinary numeric schemas.
export function parseMessage(text: string) {
  const sources = new WeakMap<object, Map<string, string>>()
  function restore(parent: Record<string, unknown>, key: string) {
    const value = parent[key]
    if (typeof value === 'number') {
      const source = sources.get(parent)?.get(key)
      if (source) parent[key] = JSON.rawJSON(source)
    } else if (value && typeof value === 'object' && !JSON.isRawJSON(value)) {
      for (const field of Object.keys(value)) restore(value as Record<string, unknown>, field)
    }
  }
  return JSON.parse(text, function (key, value, { source }) {
    if (needsSource(value, source)) {
      sources.getOrInsertComputed(this, () => new Map()).set(key, source!)
    }
    if (value?.do === 'request' && Object.hasOwn(value, 'body')) restore(value, 'body')
    if (value?.previous && Object.hasOwn(value.previous, 'actual')) restore(value.previous, 'actual')
    return value
  })
}

// z.json() copies a raw number as an object with a field called rawJSON.
export const rawNumber = z.unknown().refine(
  (value): value is RawJSON => JSON.isRawJSON(value) && /^-?\d/.test(value.rawJSON), { abort: true },
)
// Claude Code parses what Claude wrote and prints it again. By then two long IDs can be the same number.
const number = z.number().refine(value => !unsafe(value),
  'Integers beyond 9007199254740991 can lose digits before they arrive here. Write {"rawJSON": "<all digits>"} in place of the number.')
export type JsonValue = string | number | RawJSON | boolean | null | JsonValue[] | { [key: string]: JsonValue }
export const JsonValue: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.string(), number, z.boolean(), z.null(), rawNumber, z.array(JsonValue), z.record(z.string(), JsonValue),
]))
