import { spawn } from 'node:child_process'
import { setTimeout } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { talk } from '@vostride/protocol/talk'

export type Worker = ReturnType<typeof startWorker>

export function startWorker(signal: AbortSignal) {
  signal.throwIfAborted()
  const { PATH, HOME, USER, TMPDIR, PLAYWRIGHT_BROWSERS_PATH } = process.env
  const child = spawn(process.execPath, [fileURLToPath(import.meta.resolve('@vostride/worker/main'))], {
    stdio: ['pipe', 'pipe', 'ignore'], env: { PATH, HOME, USER, TMPDIR, PLAYWRIGHT_BROWSERS_PATH },
  })
  const peer = talk({ input: child.stdout, output: child.stdin, signal })
  const ended = Promise.withResolvers<void>()
  // It says nothing before its browser runs.
  const started = Promise.withResolvers<boolean>()
  child.stdout.once('data', () => started.resolve(true))
  child.once('error', () => { void peer.close() })
  child.once('exit', () => { void peer.close() })
  child.once('close', () => {
    started.resolve(false)
    ended.resolve()
  })

  // EOF lets the worker finish its own attempts and close Chromium before we publish the evidence.
  return {
    ...peer,
    ready: started.promise,
    get available() { return child.stdin.writable && !child.stdout.destroyed },
    async [Symbol.asyncDispose]() {
      const finished = Promise.all([peer.close(), ended.promise])
      const grace = (ms: number) => setTimeout(ms, undefined, { ref: false })
      if (await Promise.race([finished, grace(5000)])) return
      child.kill('SIGTERM')
      if (await Promise.race([finished, grace(2000)])) return
      child.kill('SIGKILL')
      await finished
    },
  }
}
