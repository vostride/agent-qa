import { execFile } from 'node:child_process'
import { hash } from 'node:crypto'
import { hostname } from 'node:os'
import { promisify } from 'node:util'
import { docker, DockerError, remove } from './docker.ts'

const ps = promisify(execFile)
const owner = `vostride.owner=${hash('sha256', `${hostname()}/${process.getuid!()}`)}`
const startTime = /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d\d:\d\d:\d\d \d{4}$/
let started: string | undefined

async function startOf(pid: number, signal: AbortSignal) {
  const { stdout } = await ps('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { env: { LC_ALL: 'C', TZ: 'UTC' }, signal, timeout: 5000 })
  return stdout.trim().replaceAll(/ +/g, ' ')
}

export async function ownership(signal: AbortSignal) {
  try {
    started ??= await startOf(process.pid, signal)
    if (startTime.test(started)) return ['--label', owner, '--label', `vostride.pid=${process.pid}`, '--label', `vostride.started=${started}`]
  } catch {
    signal.throwIfAborted()
  }
  throw new DockerError('Cannot identify the process that owns this container.')
}

async function abandoned(pid: number, start: string, signal: AbortSignal) {
  try {
    process.kill(pid, 0)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
  // A live process might have inherited a dead runner's PID. Leave it alone if we cannot tell.
  try {
    const current = await startOf(pid, signal)
    return startTime.test(current) && current !== start
  } catch {
    return false
  }
}

export async function reap(run: AbortSignal) {
  if (run.aborted) return
  // Once cleanup has begun, a second interrupt must not leave the rest of a dead runner's containers behind.
  const signal = AbortSignal.timeout(30_000)
  const format = '{{.Label "vostride.holder"}} {{.ID}} {{.Names}} {{.Label "vostride.pid"}} {{.Label "vostride.started"}}'
  let rows: string
  try {
    rows = await docker([
      'ps', '--all', '--no-trunc', '--filter', `label=${owner}`, '--filter', 'label=vostride.run', '--filter', 'label=vostride.attempt', '--format', format,
    ], { signal, seconds: 5 })
  } catch (error) {
    if (signal.aborted) return
    if (!(error instanceof DockerError)) throw error
    console.error('Docker could not list abandoned containers. The next verification will check again.')
    return
  }
  const runners = new Map<string, Promise<boolean>>()
  // The holder owns the volume. Docker can remove it only after the other containers have gone.
  for (const row of rows.split('\n').toSorted()) {
    if (signal.aborted) break
    const match = /^(?:true )?([a-f0-9]{64}) vostride-[a-f0-9-]{36} ([1-9]\d*) (.+)$/.exec(row.trimStart())
    if (!match) continue
    const [, id, pid, start] = match
    if (!startTime.test(start!)) continue
    if (await runners.getOrInsertComputed(`${pid} ${start}`, () => abandoned(Number(pid), start!, signal))) await remove(id!)
  }
}
