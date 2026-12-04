import { z } from 'zod'
import { isCanonicalHookId, isCanonicalTestId } from '@vostride/agent-qa-ids'
import { DurationString } from './primitives.js'
import { retiredStepKeyScan, retiredTestKeyScan, retiredUseKeyScan } from './retired-keys.js'
import { UseOverrideSchema } from './use-schema.js'

const OptionalDuration = DurationString.optional()

export const CaptureConfigSchema = z.strictObject({
  variable: z.string(),
  method: z.enum(['regex', 'selector', 'ai']),
  pattern: z.string().optional(),
  selector: z.string().optional(),
  description: z.string().optional(),
})

export const TestStepSchema = z.union([
  z.string(),
  z.strictObject({
    step: z.string(),
    timeout: OptionalDuration,
    capture: CaptureConfigSchema.optional(),
  }),
])

const HookIdSchema = z.string().refine((value) => isCanonicalHookId(value), {
  error: 'Hook ID must be h_ followed by 10 id-agent words',
})

const TestDefinitionObject = z.strictObject({
  'test-id': z.string().refine((value) => isCanonicalTestId(value), {
    error: 'Test ID must be t_ followed by 10 id-agent words',
  }),
  name: z.string(),
  target: z.string(),
  context: z.string().optional(),
  use: retiredUseKeyScan.pipe(UseOverrideSchema).optional(),
  setup: z.array(HookIdSchema).optional(),
  teardown: z.array(HookIdSchema).optional(),
  steps: z.array(retiredStepKeyScan.pipe(TestStepSchema)).min(1),
})

// The scan runs before the strict object: zod skips refinements after a strict parse rejects.
export const TestDefinitionSchema = retiredTestKeyScan.pipe(TestDefinitionObject)
