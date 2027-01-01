import { z } from 'zod'

export const explain = z.prettifyError

export const Answer = z.enum(['broken', 'works', 'could not check', 'nothing to check'])
export type Answer = z.infer<typeof Answer>

export const Build = z.enum(['before', 'after', 'failing'])
export type Build = z.infer<typeof Build>

export const Id = z.string().regex(/\S/, 'Expected nonempty text')
  .regex(/^[^/\\{}\x00-\x1f]+$/).refine((s) => s !== '.' && s !== '..')

export const Recipe = z.strictObject({
  image: z.string().regex(/^[a-z0-9][\w./:@-]*$/i, 'Write the name of an image, such as node:24'),
  start: z.array(z.string()).nonempty(),
  environment: z.record(z.string().regex(/^[a-z_]\w*$/i, 'This is no name for a variable'), z.string()).default({}),
  ready: z.string().min(1),
  people: z.record(z.string().min(1), z.string().startsWith('/')).default({}),
  startData: z.record(z.string().min(1), z.string()).default({}),
})
export type Recipe = z.infer<typeof Recipe>

const folder = z.string().regex(/^[^/]/, 'Write a folder relative to this file')

export const Input = z.strictObject({
  version: z.literal(1),
  before: folder,
  after: folder,
  message: z.string(),
  recipe: Recipe,
})
export type Input = z.infer<typeof Input>

export const Control = z.enum([
  'without the deciding step', 'on the failing build', 'as another person', 'with another step', 'on an empty reading',
  'with the app stopped',
])
export type Control = z.infer<typeof Control>

export const Attempt = z.strictObject({
  id: Id,
  purpose: z.enum(['again', 'before', 'control', 'first', 'look', 'start']),
  control: Control.exclude(['on an empty reading']).optional(),
})
export type Attempt = z.infer<typeof Attempt>

// Only “app” can count against a build. Everything else is trouble around it
export const Cause = z.enum(['app', 'dependency', 'disk', 'docker', 'extension', 'memory', 'network', 'permission', 'recipe', 'volume'])
export type Cause = z.infer<typeof Cause>

export const Stop = z.strictObject({
  id: Id,
  attempt: Attempt,
  build: Build,
  stage: z.enum(['create', 'data', 'start', 'ready', 'page']),
  command: z.array(z.string()),
  cause: Cause,
  exitCode: z.int().optional(),
  status: z.int().optional(),
  lastLines: z.array(z.string()),
})
export type Stop = z.infer<typeof Stop>

export const Lookup = z.strictObject({ name: z.string().min(1), count: z.int().positive(), step: z.int().positive().optional() })
export type Lookup = z.infer<typeof Lookup>

export const Probe = z.strictObject({
  attempt: Attempt, build: Build, data: z.literal('seed').optional(), stop: Stop.optional(), lookups: z.array(Lookup).optional(),
})
export type Probe = z.infer<typeof Probe>
