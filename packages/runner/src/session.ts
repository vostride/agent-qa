import { spawn } from 'node:child_process'
import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { allowed, job, together, tool, type Job, type ToolCall, type ToolResult } from '@vostride/protocol/session'
import { codes, handle, talk, TalkError } from '@vostride/protocol/talk'

type Options = {
  job: Job
  signal: AbortSignal
  handleTool?: (call: ToolCall & { signal: AbortSignal }) => Promise<ToolResult>
  entry?: URL
}

// The model shares the child's process group. It may still be alive after the child exits.
function signalGroup(pid: number, signal: NodeJS.Signals | 0) {
  try {
    process.kill(-pid, signal)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    return false
  }
}

async function stopGroup(pid: number) {
  if (!signalGroup(pid, 'SIGTERM')) return
  for (let i = 0; i < 30; i++) {
    await setTimeout(100)
    if (!signalGroup(pid, 0)) return
  }
  signalGroup(pid, 'SIGKILL')
}

export async function startSession({ job: input, signal, handleTool, entry }: Options) {
  signal.throwIfAborted()
  const request = job.params.parse(input)
  const failed = new AbortController()
  const active = AbortSignal.any([signal, failed.signal, AbortSignal.timeout(Math.ceil(request.seconds * 1000))])
  const seen = new Set<string>()
  const accepted = new Set<string>()
  let alone = Promise.resolve()
  let all: Promise<unknown> = alone

  // Keep the order here, per child. An expect may itself need another session before it can answer.
  // Some calls can run side by side. Each of the others waits for all before it, and all after it wait too.
  const handler = handle(tool, async (call, context) => {
    if (!allowed[request.mode].includes(call.name) || !handleTool) return { refused: 'This job has no such tool.' }
    if (seen.has(call.id)) return { refused: 'This call already arrived. Do not repeat it.' }
    seen.add(call.id)
    const signal = AbortSignal.any([active, context.signal])
    const next = Promise.withResolvers<void>()
    const free = together.has(call.name)
    const prior = free ? alone : all
    all = free ? Promise.all([all, next.promise]) : next.promise
    if (!free) alone = next.promise
    try {
      await prior
      signal.throwIfAborted()
      const answer = await handleTool({ ...call, signal })
      signal.throwIfAborted()
      const checked = tool.result.safeParse(answer)
      if (!checked.success) throw new Error('Invalid answer to a session tool')
      if ('text' in checked.data) accepted.add(call.id)
      return checked.data
    } catch (error) {
      if (!signal.aborted) failed.abort(error)
      throw error
    } finally {
      next.resolve()
    }
  })

  await using folder = await mkdtempDisposable(join(tmpdir(), 'vostride-'))
  const { PATH, HOME, USER, TMPDIR } = process.env
  active.throwIfAborted()
  const child = spawn(process.execPath, [fileURLToPath(entry ?? import.meta.resolve('@vostride/session/main'))], {
    cwd: folder.path, env: { PATH, HOME, USER, TMPDIR }, detached: true, stdio: ['pipe', 'pipe', 'ignore'],
  })
  const closed = Promise.withResolvers<void>()
  child.once('close', () => closed.resolve())
  child.once('error', () => failed.abort(new Error('Could not start the session')))
  const peer = talk({ input: child.stdout, output: child.stdin, handlers: [handler] })
  // A descendant can hold stdout open long after the session itself has gone.
  const ended = () => new TalkError({ code: codes.closed, message: `Session ended with ${child.signalCode ?? child.exitCode}` })
  const unexpectedExit = () => failed.abort(ended())
  child.once('exit', unexpectedExit)
  let result
  try {
    result = await peer.call(job, request, active)
  } catch (error) {
    active.throwIfAborted()
    if (!(error instanceof TalkError) || error.code !== codes.closed) throw error
    result = error
  } finally {
    child.off('exit', unexpectedExit)
    // First let EOF stop the model cleanly, even when a tool was still waiting.
    await Promise.race([Promise.all([peer.close(), closed.promise]), setTimeout(3500, undefined, { ref: false })])
    // EOF can precede the exit status. Only replace the pipe error before we send any signals.
    if (result instanceof TalkError && (child.signalCode || child.exitCode)) result = ended()
    if (child.pid) await stopGroup(child.pid)
    // Shutdown may have outlasted the grace period. Wait for the runner to finish
    // saving what the tools observed, even if their caller has already gone.
    await all
  }

  if (result instanceof TalkError) throw result
  if (child.exitCode !== 0) throw ended()
  if (result.accepted.some(id => !accepted.has(id))) throw new Error('The session reported a call the runner did not accept')
  if (!('reason' in result)) {
    if (accepted.size !== result.accepted.length) throw new Error('The session missed a tool answer')
    if ((request.mode === 'replacement') !== !!result.answer) throw new Error('Unexpected answer for this job')
  }
  return result
}
