import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Lookup, Recipe } from '@vostride/protocol/base'
import { load, mark, quiet, start } from '@vostride/protocol/extension'
import type { Peer } from '@vostride/protocol/talk'
import { fill, named, type Addresses } from '../fill.ts'
import { diagnostic, hidePrivate, hideSecrets } from '../inputs.ts'
import { dataFolder, restore, serviceFolder } from '../rooms/data.ts'
import { docker, DockerError } from '../rooms/docker.ts'
import type { Holder } from '../rooms/holder.ts'
import { callbacks, type Evidence } from './callbacks.ts'
import { CallbackError, limits, startExtension, type Process } from './process.ts'
import { openRoom } from './room.ts'
import type { Shelf } from './shelf.ts'

type Setup = {
  addresses: Addresses, recipe: Recipe, origins: string[], shelf: Shelf, run: string, signal: AbortSignal
  holder: Holder, empty: boolean
}

// The extensions of one attempt. Each has a closed container of its own, so none reads the files or the messages of another.
// All of them and the app share one network, which outlives the app when that starts again.
export async function openServices({ addresses, recipe, origins, shelf, run, signal, holder, empty }: Setup) {
  const environment = Object.fromEntries(Object.entries(recipe.environment).map(([key, value]) => [key, fill(value, addresses)]))
  const required = named(recipe)
  const app = { url: 'http://127.0.0.1:8080', data: dataFolder, people: recipe.people, origins }
  let container: string | undefined
  const lines: string[] = []
  const tooLong = 'The app log is larger than 8 MB.'
  let logBytes = 1
  function keep(line: string) {
    if (logBytes > limits.bytes) return
    // Include quotes and separators, so even a stream of empty lines has a bound.
    logBytes += Buffer.byteLength(JSON.stringify(line)) + 1
    if (logBytes > limits.bytes) {
      lines.length = 0
      lines.push(tooLong)
    } else lines.push(line)
  }
  function log() {
    if (logBytes > limits.bytes) throw new CallbackError(tooLong)
    return [...lines]
  }
  // The app or another service can repeat a private input long after the call that supplied it.
  const privateValues = new Set<string>()
  const mask = (text: string) => diagnostic(hidePrivate(text, privateValues), environment)
  await using opened = new AsyncDisposableStack()
  await using blank = await mkdtempDisposable(join(tmpdir(), 'vostride-'))
  const parts = new Map<string, Process & { call(evidence?: Evidence): Peer['call'] }>()
  const containers = new Map<string, string>()
  const failed = new Map<string, string>()
  let trouble: DockerError | undefined
  // Every start records its own failure. Wait for all of them before disposing the stack.
  await Promise.all(addresses.entries().map(async ([name, { host, port }]) => {
    try {
      const code = await shelf.program(name)
      const { id } = opened.use(await openRoom({ code, options: holder.extension, image: holder.image, signal }))
      // Only this container has /service. Its user can write there and cannot change /mnt.
      await docker(['cp', '--quiet', '-a', blank.path, `${id}:${serviceFolder}`], { signal })
      const seed = !empty && shelf.seeds.get(name)
      if (seed) await restore(seed, id, run, signal, serviceFolder)
      const { handlers, call } = callbacks({ container: () => container, keep, log, mask }, signal)
      const part = opened.use(startExtension({
        container: id, name, role: 'test', handlers, host: required.has(name) ? host : undefined, environment, signal, privateValues,
      }))
      const offers = await part.within(10)(load, { settings: shelf.settings(name), standIn: crypto.randomUUID() })
      // Cases were written for what it offered when it was loaded alone.
      if (!isDeepStrictEqual(offers, shelf.offers(name))) throw new Error(part.problem('It registers something else in a test than without one. Register the same each time.'))
      const { listens } = await part.within(10)(start, { port, folder: serviceFolder, app })
      if (required.has(name) && !listens) {
        failed.set(name, part.problem('Nothing is listening on its port. Add a test_start handler to listen on the port it gets.'))
        return
      }
      parts.set(name, { ...part, call: evidence => call(part, evidence) })
      containers.set(name, id)
    } catch (error) {
      if (error instanceof DockerError) trouble ??= error
      else failed.set(name, (error as Error).message)
    }
  }))
  signal.throwIfAborted()
  if (trouble) throw trouble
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
    network: holder.network, addresses, origins, lookups: (): Lookup[] => [],
    get app() { return container },
    set app(id: string | undefined) { container = id },
    containers, seeds: shelf.seeds,
    async finish() {
      const issues = await Promise.all(parts.values().map(part => part.finish()))
      parts.clear()
      return issues.find(Boolean)
    },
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
    keep, log,
    // Mask a multi-line header before taking the tail, even when its name falls outside the last ten lines.
    publicLog: (log: string[] = lines) => log.length ? mask(log.join('\n')).split('\n') : [],
    // Keep the first match for each "says" check. Other fields can echo the same password.
    hide(phrases: string[]) {
      const missing = new Set(phrases)
      return (text: string, expected = false) => {
        const found = missing.values().filter(words => text.includes(words)).toArray()
        for (const words of found) missing.delete(words)
        return expected ? text : hideSecrets(hidePrivate(text, privateValues, found), environment, found)
      }
    },
    call: (name: string, evidence?: Evidence) => part(name).call(evidence),
    async [Symbol.asyncDispose]() {
      // When the time is over, the attempt still asks what the app waited for. Later this end must not look like a failure.
      await Promise.allSettled([asked])
      parts.clear()
      await resources.disposeAsync()
    },
  }
}
export type Services = Awaited<ReturnType<typeof openServices>>
