import { z } from 'zod'
import { Method } from './cases.ts'

// Leave space for the headers and the envelope after base64 encoding in an 8 MB message.
export const bodyLimit = 6_000_000
const headers = z.record(z.string(), z.string())
export const http = {
  method: 'http',
  params: z.strictObject({ method: Method, url: z.string(), headers, body: z.string().optional() }),
  result: z.strictObject({ status: z.int().min(200).max(599), headers, body: z.string() }),
} as const
export type HttpRequest = z.infer<typeof http.params>
export type HttpReply = z.infer<typeof http.result>

// The runner chooses the handler and supplies only the part of the finished run it may see.
const text = z.string()
const bug = z.strictObject({ id: text, title: text, text, kind: z.enum(['behavior', 'accessibility', 'start']) })
export const runEnd = {
  method: 'run_end',
  params: z.strictObject({
    handler: z.int().nonnegative(),
    run: z.strictObject({
      verdict: z.enum(['broken', 'works', 'could not check', 'nothing to check']),
      message: text, report: text, bugs: z.array(bug), commit: text.optional(), branch: text.optional(),
    }),
  }),
  result: z.null(),
} as const
