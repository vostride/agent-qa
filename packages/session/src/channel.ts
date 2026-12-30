import { allowed, job, together, tool, type Job, type SessionResult } from '@vostride/protocol/session'
import { handle, talk, type Peer } from '@vostride/protocol/talk'
import { descriptions } from './descriptions.ts'
import type { Tool } from './model/tools.ts'

export function sessionTools(mode: Job['mode'], runner: Peer, signal: AbortSignal): Tool[] {
  const tools: Tool[] = []
  for (const { shape } of tool.params.options) {
    const name = shape.name.value
    if (!allowed[mode].includes(name)) continue
    tools.push({
      name, description: descriptions[name], input: shape.input, together: together.has(name),
      call(input, context) {
        const call = tool.params.parse({ id: context.id, name, input })
        return runner.call(tool, call, AbortSignal.any([signal, context.signal]))
      },
    })
  }
  return tools
}

type Run = (request: Job, context: { tools: Tool[], signal: AbortSignal }) => Promise<SessionResult>

// The process has one reader and one job. Even a second request on the same pipe gets no context.
export async function serveSession(run: Run) {
  let started = false
  const runner: Peer = talk({
    input: process.stdin, output: process.stdout,
    handlers: [handle(job, async (request, { signal }) => {
      if (started) throw new Error('This session already has a job')
      started = true
      const finished = new AbortController()
      const tools = sessionTools(request.mode, runner, AbortSignal.any([signal, finished.signal]))
      try {
        return await run(request, { tools, signal })
      } finally {
        finished.abort()
      }
    })],
  })
  await runner.closed
}
