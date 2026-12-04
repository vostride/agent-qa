import { z } from 'zod'

export type InfrastructureCause = 'remote-refused' | 'session-unavailable' | 'session-disconnected'
export const INFRASTRUCTURE_CAUSES = [
  'remote-refused', 'session-unavailable', 'session-disconnected',
] as const satisfies readonly InfrastructureCause[]

export const InfrastructureOutcomeSchema = z.strictObject({
  cause: z.enum(INFRASTRUCTURE_CAUSES),
  message: z.string(),
  remote: z.strictObject({
    name: z.string(),
    protocol: z.string(),
    origin: z.string(),
  }).optional(),
})
export type InfrastructureOutcome = z.infer<typeof InfrastructureOutcomeSchema>
