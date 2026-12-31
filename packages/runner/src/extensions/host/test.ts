import { existsSync, readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { mark, quiet, read, start, step } from '@vostride/protocol/extension'
import { handle } from '@vostride/protocol/talk'
import { unavailable, type Extension, type Part } from './offers.ts'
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

export function inTest({ readings, steps, starts }: Extension, host?: string) {
  let url = ''
  const app = {
    get url() { return url },
    get data() { return unavailable('app.data') },
    get exec() { return unavailable('app.exec') },
    get log() { return unavailable('app.log') },
    get as() { return unavailable('app.as') },
  }
  let stepNumber: number | undefined
  const idle = watch(() => stepNumber)
  return [
    handle(start, async ({ port, app: given }) => {
      url = given.url
      for (const { begin } of starts) await begin({ port, app, get folder() { return unavailable('folder') } })
      const appPort = Number(new URL(url).port)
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
    handle(read, async use => {
      const result = await find('reading', readings, use).execute(use.input, { as: use.as, app })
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
    handle(step, async use => {
      await find('step', steps, use).execute(use.input, { as: use.as, app })
      return null
    }),
  ]
}
