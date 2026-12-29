import { once } from 'node:events'
import { appendFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { person, start, type Person } from '../packages/engine/src/context.ts'
import { handle, talk } from '../packages/protocol/src/talk.ts'
import { begin, end, look, read, step, type Begin, type Reading, type StepResult } from '../packages/protocol/src/worker.ts'

// Use real tabs and HTTP. Script the effects of clicks and what the worker reports.
const signal = new AbortController().signal
let browser: ReturnType<typeof start> | undefined
const attempts = new Map<string, Begin & { peopleInApp: Map<string, Person>, results: Map<string, string> }>()
async function client(id: string, as: string) {
  const { people, address, peopleInApp } = attempts.get(id)!
  if (peopleInApp.has(as)) return peopleInApp.get(as)!
  browser ??= start(signal)
  const who = await person(await browser, { ...people[as]!, address, signal })
  peopleInApp.set(as, who)
  return who
}

const peer = talk({ input: process.stdin, output: process.stdout, handlers: [
  handle(begin, async input => {
    if (attempts.has(input.attempt.id)) throw new Error()
    attempts.set(input.attempt.id, { ...input, peopleInApp: new Map(), results: new Map() })
    await writeFile(join(input.folder, 'people'), JSON.stringify(input.people))
    return {}
  }),
  handle(step, async ({ attempt, step }): Promise<StepResult> => {
    if (!('as' in step)) throw new Error()
    const { results, folder } = attempts.get(attempt)!
    await appendFile(join(folder, 'actions'), JSON.stringify(step) + '\n')
    if (step.do === 'click') {
      if (step.name === 'Remove') return { outcome: 'not sent', because: 'Two buttons have this label.' }
      if (step.name === 'Pay') return { outcome: 'unknown', because: 'The tab closed during payment.' }
      if (step.name === 'Reserve') return {
        outcome: 'done', status: 409, form: { path: '/', button: 'Reserve', outcome: 'refused' }, after: { path: '/', status: 409 },
      }
      if (step.makes) {
        const made = step.name === 'Wrong key' ? 'elsewhere' : step.makes.name
        return { outcome: 'done', made: { [made]: attempt } }
      }
    }
    if (step.do === 'open') {
      const who = await client(attempt, step.as)
      const { path, status, empty, scriptErrors, notLoaded } = await who.open(step.path, step.tab)
      return { outcome: 'done', after: { path, status, empty, scriptErrors, notLoaded },
        scan: { state: 'complete', id: 'local', as: step.as, path, violations: [] } }
    }
    if (step.do === 'request') {
      if (step.path === '/worker') process.kill(process.pid, 'SIGKILL')
      const who = await client(attempt, step.as)
      try {
        const { status, body } = await who.request(step)
        if (step.result) results.set(step.result, body.toString())
        return { outcome: 'done', status }
      } catch {
        return { outcome: 'unknown', because: 'Request lost' }
      }
    }
    return { outcome: 'done' }
  }),
  handle(look, async ({ attempt, as, tab, picture }) => {
    const who = await client(attempt, as)
    const { text, path, notLoaded } = await who.look(tab)
    const kept = picture ? ['preview.png'] : []
    if (picture) await writeFile(join(attempts.get(attempt)!.folder, kept[0]!), await who.picture(tab))
    return { text, path, notLoaded, kept }
  }),
  handle(read, async ({ attempt, reading, ...identity }, context): Promise<Reading> => {
    const current = attempts.get(attempt)!
    const { folder, build, results } = current
    const person = reading.as
    const field = 'column' in reading ? [reading.column].flat() : ['value']
    const facts = { ...identity, attempt: current.attempt, build, person, place: '/', record: '', field, state: 'read' as const }
    if ('result' in reading) return { ...facts, value: results.get(reading.result)! }
    if ('term' in reading) {
      if (reading.term === 'other') return { ...facts, id: 'other', value: 'false' }
      if (reading.term === 'unavailable') return { ...facts, value: '0', after: { path: '/stock', status: 502 } }
      return { ...facts, value: '"Already reserved"' }
    }
    if ('file' in reading) {
      await appendFile(join(folder, 'downloads'), 'one')
      const file = join(folder, 'receipt.csv')
      if (reading.link === 'Slow') {
        await writeFile(file, 'partial')
        if (!context.signal.aborted) await once(context.signal, 'abort')
        await writeFile(join(folder, 'late'), '')
      } else {
        const who = await client(attempt, person)
        const { body } = await who.request({ method: 'GET', path: '/receipt/' + reading.file })
        await writeFile(file, body)
      }
      return { ...facts, kept: ['receipt.csv'], value: JSON.stringify([reading.file]) }
    }
    const who = await client(attempt, person)
    const view = reading.path ? await who.open(reading.path, reading.tab) : await who.look(reading.tab)
    return { ...facts, value: JSON.stringify(view.lines) }
  }),
  handle(end, async ({ attempt }) => {
    const { peopleInApp, folder } = attempts.get(attempt)!
    await Promise.all(peopleInApp.values().map(who => who.close()))
    attempts.delete(attempt)
    await appendFile(join(folder, 'ended'), 'once')
    return {}
  }),
] })
await peer.closed
await (await browser)?.close()
