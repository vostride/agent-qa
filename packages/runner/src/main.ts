import { resolve } from 'node:path'
import { CannotBegin } from './cannot-begin.ts'
import { startClock } from './clock.ts'
import { literal } from './plain.ts'
import { exitCode, render, unsaved } from './report.ts'
import { verify } from './run.ts'
import { CannotSave } from './store.ts'

// Older ones can be made to run code by the JSON that an app sends (CVE-2026-143945). If pnpm can't download this one, it takes what is there
const oldestNode = '26.15.1'

// Whatever goes wrong in here says nothing about the app. Node itself would end with 1, and that means broken
process.exitCode = exitCode('could not check')
const stop = new AbortController()
process.on('uncaughtException', (error) => {
  console.error(error)
  stop.abort()
})
for (const name of ['SIGHUP', 'SIGINT', 'SIGTERM'] as const) process.on(name, () => stop.abort())
// If the terminal is gone, there is still something to clean up and to save
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {})

const clock = startClock(stop.signal)
try {
  const { node } = process.versions
  if (node.localeCompare(oldestNode, 'en', { numeric: true }) < 0) {
    throw new CannotBegin(`vostride needs Node ${oldestNode} or newer, and this is ${node}. Run pnpm install again while you are online, it gets the right one.`)
  }
  const [file, ...more] = process.argv.slice(2)
  if (!file || file.startsWith('-') || more.length) throw new CannotBegin('Use it like this: pnpm verify <file>')

  const run = await verify({ file: resolve(file), root: process.cwd(), clock, say: (line) => console.error(line) })
  console.log(render(run))
  process.exitCode = exitCode(run.answer)
} catch (error) {
  if (error instanceof CannotSave) console.log(unsaved(error.cause))
  else {
    const stopped = clock.signal.aborted && error === clock.signal.reason
    console.error(stopped ? 'Stopped before anything began.' : error instanceof CannotBegin ? error.message.split('\n').map(literal).join('\n') : error)
    if (stopped || error instanceof CannotBegin) process.exitCode = exitCode()
  }
}
