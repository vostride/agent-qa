import { existsSync, readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { exec, log, mark, openCalls, quiet, read, start, step } from '@vostride/protocol/extension'
import { handle, type Peer } from '@vostride/protocol/talk'
import { limit } from '../../limit.ts'
import { signIn } from './app.ts'
import { explain } from './explain.ts'
import type { Extension, Part } from './offers.ts'
import { watch } from './quiet.ts'

type Use = { name: string, input: Record<string, string>, as: string }

function find(kind: string, parts: Map<string, Part>, { name, input }: Use) {
  const part = parts.get(name)
  if (!part) {
    const others = parts.keys().toArray().join(', ')
    throw new Error(`It has no ${kind} “${name}”${others && `, only ${others}`}`)
  }
  const names = Object.keys(part.parameters ?? {})
  const wrong = new Set(Object.keys(input)).symmetricDifference(new Set(names)).values().next().value
  if (wrong) throw new Error(`“${name}” takes ${names.join(', ') || 'nothing'}. Look at “${wrong}”`)
  return part
}

// The network belongs to the test. Inspect the listening sockets without making a connection
// that the extension might record as a call from the app.
async function listeners(appPort: number, host?: string) {
  await setImmediate()
  const ports = new Set<number>()
  // /proc gives IPv4 addresses as a hexadecimal word in host byte order.
  const address = host && Buffer.from(host.split('.').map(Number)).readUInt32LE()
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    if (!existsSync(table)) continue
    for (const line of readFileSync(table, 'utf8').split('\n')) {
      const [, socket, , state] = line.trim().split(/\s+/)
      if (state !== '0A') continue
      const [ip, port] = socket!.split(':')
      const number = Number.parseInt(port!, 16)
      const bound = Number.parseInt(ip!, 16)
      if (number === appPort || !address || !bound || bound === address) ports.add(number)
    }
  }
  return ports
}

export function inTest({ readings, steps, starts }: Extension, ask: Peer['call'], host?: string) {
  let current = { url: '', data: '' }
  let signedIn: ReturnType<typeof signIn>
  const send = limit(openCalls)
  let stepNumber: number | undefined
  const idle = watch(() => stepNumber)

  async function execute(kind: 'step' | 'reading', use: Use, call: string, signal: AbortSignal) {
    const part = find(kind, kind === 'step' ? steps : readings, use)
    const pending = new Set<Promise<unknown>>()
    let failed: Error | undefined
    let closed = false
    let used = false

    // Observe a rejection immediately, even if the author never awaits it or catches it.
    function track<T>(work: () => Promise<T>) {
      const site = new Error()
      if (closed) {
        site.message = 'The handler had already ended. Wait for every command, log and request that it starts.'
        failed ??= site
        // Left unhandled, a call from a timer ends the extension with its line instead of being lost.
        return Promise.reject<T>(site)
      }
      const result = work()
      pending.add(result)
      void result.then(() => pending.delete(result), cause => {
        site.cause = cause
        failed ??= site
        pending.delete(result)
      })
      return result
    }
    const app = {
      ...current,
      exec: (...command: string[]) => track(() => send(async () => {
        if (!command[0] || command.some(word => typeof word !== 'string' || word.includes('\0'))) {
          throw new Error('Give app.exec the program and its arguments as separate strings.')
        }
        return ask(exec, { call, command }, signal)
      }, { signal })),
      log: () => track(() => send(() => ask(log, { call }, signal), { signal })),
      as: (person: string) => (path: string, init?: RequestInit) => track(() => signedIn(person)(path, {
        ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      })),
    }
    const test = {
      app,
      get as() {
        if (!closed) used = true
        return use.as
      },
    }
    let value
    let thrown: { error: unknown } | undefined
    try {
      value = await part.execute(use.input, test)
    } catch (error) {
      thrown = { error }
    }
    closed = true
    await Promise.allSettled(pending)
    if (thrown && (!failed || thrown.error !== failed.cause)) {
      if (failed) throw new Error(explain(thrown.error) + ' ' + explain(failed))
      throw thrown.error
    }
    if (failed) throw failed
    if (kind === 'step' && !used && use.as !== 'visitor') {
      throw new Error(`“${use.name}” does not use “as”. For this step write visitor instead of “${use.as}”.`)
    }
    return value
  }
  return [
    handle(start, async ({ port, folder, app: given }, { signal }) => {
      current = { url: given.url, data: given.data }
      signedIn = signIn({ ...given, signal })
      for (const { begin } of starts) await begin({ port, app: { ...current }, folder })
      const appPort = Number(new URL(current.url).port)
      const ports = await listeners(appPort, host)
      if (ports.has(appPort)) throw new Error('An extension is listening on the app’s port. Listen on the port that test_start gives you.')
      if (host && !ports.has(port) && starts.length) throw starts[0]!.missing
      return { listens: ports.has(port) }
    }),
    handle(mark, ({ step }) => {
      stepNumber = step
      return null
    }),
    handle(quiet, idle),
    handle(read, async (use, { id, signal }) => {
      const result = await execute('reading', use, use.call ?? id, signal)
      const answer = read.result.safeParse(result)
      if (answer.success) return answer.data
      // JSON would silently turn dates into text and NaN into null. Point to the cell without echoing its contents.
      const [issue] = answer.error.issues
      if (issue?.code === 'invalid_union') {
        const [row, column] = issue.errors[2]?.[0]?.path ?? []
        if (typeof row === 'number' && typeof column === 'string') {
          throw new Error(`“${use.name}” has an invalid value in row ${row + 1}, column “${column}”. Return text, a finite number, a boolean or null.`)
        }
      }
      throw new Error(`“${use.name}” has to return a text, number, boolean or null, a list of them, or rows with one of them in each column`)
    }),
    handle(step, async (use, { id, signal }) => {
      await execute('step', use, use.call ?? id, signal)
      return null
    }),
  ]
}
