import { spawn } from 'node:child_process'
import { addAbortListener } from 'node:events'
import type { Readable } from 'node:stream'
import type { SessionResult } from '@vostride/protocol/session'

type Reason = Extract<SessionResult, { reason: string }>['reason']

// Only messages we wrote here may leave the session. Even a parser error could quote the request.
export class ClaudeError extends Error {
  reason: Reason
  constructor(reason: Reason, detail: string) {
    super(detail)
    this.reason = reason
  }
}

// A tool answer can include 16 MB of pictures. Claude Code can print it twice in one event.
async function read(output: Readable, receive: (event: unknown) => void) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let line = ''
  for await (const chunk of output) {
    const parts = decoder.decode(chunk, { stream: true }).split('\n')
    for (const [index, part] of parts.entries()) {
      if (index) {
        receive(JSON.parse(line))
        line = ''
      }
      line += part
      if (line.length > 33_000_000) throw new ClaudeError('too long', 'Claude Code sent too much data in one message.')
    }
  }
  line += decoder.decode()
  if (line) receive(JSON.parse(line))
}

export async function claude(folder: string, args: string[], request: string, signal: AbortSignal, receive: (event: unknown) => void) {
  signal.throwIfAborted()
  const { PATH, HOME, USER, TMPDIR } = process.env
  const child = spawn('claude', args, {
    cwd: folder,
    env: {
      PATH, HOME, USER, TMPDIR, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_ARTIFACT: '1',
      // Even without tools Claude Code attaches the file behind each @/path in the request, such as in the README of an app,
      // and each CLAUDE.md of the folders above. A rule in --settings wouldn't stop that where a company allows only its own rules.
      CLAUDE_CODE_DISABLE_ATTACHMENTS: '1', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  let force: NodeJS.Timeout | undefined
  function stop() {
    if (force) return
    child.kill('SIGTERM')
    // Claude Code can be renewing the sign-in when a run ends.
    force = setTimeout(() => {
      child.kill('SIGKILL')
      child.stdout.destroy()
    }, 2000)
  }

  using _ = addAbortListener(signal, stop)
  const { promise: closed, resolve } = Promise.withResolvers<number | null>()
  child.once('error', () => resolve(null))
  child.once('close', resolve)
  let sent = true
  child.stdin.on('error', () => { sent = false })
  child.stdin.end(request)
  try {
    await read(child.stdout, receive)
    const code = await closed
    if (!child.pid) throw new ClaudeError('not reachable', 'Could not start Claude Code. Check that claude is installed and on PATH.')
    if (!sent) throw new ClaudeError('not reachable', 'Claude Code closed its input before it read the request.')
    return code
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) stop()
    await closed
    clearTimeout(force)
  }
}
