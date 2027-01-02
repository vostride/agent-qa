import { z } from 'zod'

// The name of an extension and of each part that it has. Two underscores separate an extension from its key in CI,
// so no name has two hyphens in a row.
export const Name = z.string().regex(/^[a-z\d]+(?:-[a-z\d]+)*$/, 'Use small letters and digits, with single hyphens between them')

// A service can throw outside a call. Its error follows the ordinary log on stderr.
export const uncaught = '\n[uncaught exception]\n'
export const openCalls = 8

// Every call between vostride and the process of an extension, which runs in a closed container.
const text = z.string()
const texts = z.record(text, text)
const value = z.union([text, z.number(), z.boolean(), z.null()])
export type Value = z.infer<typeof value>
// A cell that is undefined is a column that isn't there. JSON leaves it out.
const row = z.record(text, value.optional())
const part = z.strictObject({ description: text, parameters: texts })

// What .vostride/settings.json says for one extension. A mistake in the settings of another one stays with that one.
export const settingsFor = (name: string) => z.object({ extensions: z.record(text, z.unknown()).default({}) })
  .transform(({ extensions }) => Object.hasOwn(extensions, name) ? extensions[name] : {}).pipe(texts)

// The first call. The answer is everything that the extension offers. The place of a setting is where it is registered, such as `shop.ts:5`.
export const load = {
  method: 'load', params: z.strictObject({ settings: texts, standIn: text }),
  result: z.strictObject({
    readings: z.record(text, part), steps: z.record(text, part),
    searches: z.record(text, z.strictObject({ description: text })),
    events: z.array(z.enum(['test_start', 'run_end'])), endCount: z.int().nonnegative(), tracker: z.boolean(),
    settings: z.record(text, z.strictObject({ description: text, place: text })),
    keys: z.record(text, z.strictObject({ address: text, description: text })),
  }),
} as const
export type Offers = z.infer<typeof load.result>

// It listens once this has answered. Only then does the app start.
export const start = {
  method: 'start',
  params: z.strictObject({
    port: z.int().min(1).max(65535), folder: text,
    app: z.strictObject({ url: text, data: text, people: texts, origins: z.array(text) }),
  }),
  result: z.strictObject({ listens: z.boolean() }),
} as const
// The runner gives a handler a fresh id for callbacks, even when two calls use the same extension.
const use = z.strictObject({ name: text, input: texts, as: text, call: text.optional() })
export const read = { method: 'read', params: use, result: z.union([value, z.array(value), z.array(row)]) } as const
export type Answer = z.infer<typeof read.result>
export const step = { method: 'step', params: use, result: z.null() } as const
// A service can receive a request during one step and still be waiting during the next.
const number = z.int().positive().optional()
export const mark = { method: 'mark', params: z.strictObject({ step: number }), result: z.null() } as const
export const quiet = {
  method: 'quiet', params: z.strictObject({ failed: z.boolean().optional() }),
  result: z.strictObject({ problem: text.optional(), waitingSince: number }),
} as const

// Calls from the extension to the runner.
export const exec = { method: 'exec', params: z.strictObject({ call: text, command: z.array(text).nonempty() }), result: text } as const
export const log = { method: 'log', params: z.strictObject({ call: text }), result: z.array(text) } as const
