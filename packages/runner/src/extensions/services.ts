import { isDeepStrictEqual } from 'node:util'
import type { Attempt, Lookup, Recipe } from '@vostride/protocol/base'
import { load, mark, quiet, start } from '@vostride/protocol/extension'
import type { Peer } from '@vostride/protocol/talk'
import { fill, named, type Addresses } from '../fill.ts'
import { diagnostic, hidePrivate } from '../inputs.ts'
import { docker, remove, withoutProxies } from '../rooms/docker.ts'
import { isolation } from '../rooms/launch.ts'
import { ownership } from '../rooms/owner.ts'
import { startExtension, type Process } from './process.ts'
import { openRoom } from './room.ts'
import type { Shelf } from './shelf.ts'

type Setup = { names: string[], recipe: Recipe, origins: string[], shelf: Shelf, run: string, attempt: Attempt, signal: AbortSignal }

// The extensions of one attempt. Each has a closed container of its own, so none reads the files or the messages of another.
// All of them and the app share one network, which outlives the app when that starts again.
export async function openServices({ names, recipe, origins, shelf, run, attempt, signal }: Setup) {
  const addresses: Addresses = new Map(names.map((name, i) => [name, { host: `127.0.0.${2 + i}`, port: 20_001 + i }]))
  const environment = Object.fromEntries(Object.entries(recipe.environment).map(([key, value]) => [key, fill(value, addresses)]))
  const required = named(recipe)
  const app = { url: 'http://127.0.0.1:8080', data: fill('{data}'), people: recipe.people, origins }
  const lines: string[] = []
  // The app or another service can repeat a private input long after the call that supplied it.
  const privateValues = new Set<string>()
  await using opened = new AsyncDisposableStack()
  const options = [
    '--label', `vostride.run=${run}`, '--label', `vostride.attempt=${attempt.id}`, '--pull', 'never',
    ...await ownership(signal), ...isolation, ...withoutProxies,
  ]
  const image = await shelf.image(signal)
  const owner = `vostride-${crypto.randomUUID()}`
  signal.throwIfAborted()
  // Wait for create even on cancellation, so removal cannot overtake it.
  await docker(['create', '--name', owner, ...options, '--network', 'none', '--entrypoint', '', image, 'sleep', 'infinity'])
  opened.defer(() => remove(owner))
  await docker(['start', owner], { signal })
  const network = `container:${owner}`

  const parts = new Map<string, Process>()
  const failed = new Map<string, string>()
  // Every start records its own failure. Wait for all of them before disposing the stack.
  await Promise.all(names.map(async name => {
    try {
      const code = await shelf.program(name)
      const { id } = opened.use(await openRoom({ code, options: [...options, '--network', network], image, signal }))
      const { host, port } = addresses.get(name)!
      const part = opened.use(startExtension({ container: id, name, host: required.has(name) ? host : undefined, environment, signal, privateValues }))
      const offers = await part.within(10)(load, { settings: shelf.settings(name), standIn: crypto.randomUUID() })
      // Cases were written for what it offered when it was loaded alone.
      if (!isDeepStrictEqual(offers, shelf.offers(name))) throw new Error(part.problem('It registers something else in a test than without one. Register the same each time.'))
      const { listens } = await part.within(10)(start, { port, folder: '/service', app })
      if (required.has(name) && !listens) {
        failed.set(name, part.problem('Nothing is listening on its port. Add a test_start handler to listen on the port it gets.'))
        return
      }
      parts.set(name, part)
    } catch (error) {
      failed.set(name, (error as Error).message)
    }
  }))
  signal.throwIfAborted()
  function part(name: string) {
    const found = parts.get(name)
    if (!found) throw new Error(failed.get(name) ?? `The check uses no extension “${name}”.`)
    return found
  }
  const ended = () => parts.values().map(part => part.ended()).find(Boolean)
  // An attempt that is over can still ask with a signal of its own, because a silent service may have used up its time.
  async function wait(failed?: boolean, stop = signal) {
    const issues = await Promise.all(parts.entries().map(async ([name, part]) => {
      try {
        const { problem, waitingSince } = await part.within(10, stop)(quiet, { failed })
        if (problem) return part.problem(waitingSince ? `The app has waited for ${name} since step ${waitingSince}. ${problem}` : problem)
      } catch (error) {
        stop.throwIfAborted()
        return (error as Error).message
      }
    }))
    return ended() ?? issues.find(Boolean)
  }
  const resources = opened.move()
  let asked: Promise<unknown> | undefined
  return {
    network, addresses, origins, lookups: (): Lookup[] => [],
    // Why nobody would answer the app at an address that the recipe names.
    problem: (wanted: Set<string>) => wanted.values().map(name => failed.get(name)).find(Boolean),
    // The first one that has ended. From then on nothing that the app does can be held against it.
    ended, quiet: (failed?: boolean, stop?: AbortSignal) => (asked = wait(failed, stop)),
    async beginStep(step?: number) {
      try {
        await Promise.all(required.values().map(name => part(name).within(10)(mark, { step })))
      } catch (error) {
        signal.throwIfAborted()
        return ended() ?? (error as Error).message
      }
    },
    keep: (line: string) => { lines.push(line) },
    log: () => [...lines],
    // Mask a multi-line header before taking the tail, even when its name falls outside the last ten lines.
    publicLog: (log: string[]) => log.length ? diagnostic(hidePrivate(log.join('\n'), privateValues), environment).split('\n') : [],
    // Keep the first match for each "says" check. Other fields can echo the same password.
    hide(phrases: string[]) {
      const missing = new Set(phrases)
      return (text: string, expected = false) => {
        if (!privateValues.size) return text
        const found = missing.values().filter(words => text.includes(words)).toArray()
        for (const words of found) missing.delete(words)
        return expected ? text : hidePrivate(text, privateValues, found)
      }
    },
    call: (name: string): Peer['call'] => part(name).within(30),
    async [Symbol.asyncDispose]() {
      // When the time is over, the attempt still asks what the app waited for. Later this end must not look like a failure.
      await Promise.allSettled([asked])
      parts.clear()
      await resources.disposeAsync()
    },
  }
}
export type Services = Awaited<ReturnType<typeof openServices>>
