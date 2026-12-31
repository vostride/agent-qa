import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Attempt, Lookup, Recipe } from '@vostride/protocol/base'
import { load, mark, quiet, read, start } from '@vostride/protocol/extension'
import type { Peer } from '@vostride/protocol/talk'
import { fill, named, type Addresses } from '../fill.ts'
import { diagnostic, hidePrivate } from '../inputs.ts'
import { copyAsRoot, docker, remove, withoutProxies } from '../rooms/docker.ts'
import { isolation } from '../rooms/launch.ts'
import { ownership } from '../rooms/owner.ts'
import { bundle } from './bundle.ts'
import { program, startExtension, type Process } from './process.ts'
import type { Shelf } from './shelf.ts'

let host: Promise<string> | undefined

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
  const labels = ['--label', `vostride.run=${run}`, '--label', `vostride.attempt=${attempt.id}`, '--pull', 'never', ...await ownership(signal)]
  const image = await shelf.image(signal)
  const main = await (host ??= bundle(fileURLToPath(new URL('./host/main.ts', import.meta.url))))
  async function room(network: string) {
    const id = `vostride-${crypto.randomUUID()}`
    signal.throwIfAborted()
    // Wait for create even on cancellation, so removal cannot overtake it.
    await docker(['create', '--name', id, ...labels, ...isolation, '--network', network, '--entrypoint', '', ...withoutProxies, image, 'sleep', 'infinity'])
    opened.defer(() => remove(id))
    return id
  }
  const owner = await room('none')
  await docker(['start', owner], { signal })
  const network = `container:${owner}`

  await using files = await mkdtempDisposable(join(tmpdir(), 'vostride-'))
  const parts = new Map<string, Process>()
  const failed = new Map<string, string>()
  // Every start records its own failure. Wait for all of them before disposing the stack.
  await Promise.all(names.map(async name => {
    try {
      const code = await shelf.program(name)
      const folder = join(files.path, name)
      await mkdir(folder)
      await writeFile(join(folder, 'host.mjs'), main, { mode: 0o644 })
      await writeFile(join(folder, 'extension.mjs'), code, { mode: 0o644 })
      const id = await room(network)
      await copyAsRoot(folder, `${id}:${program}`, signal)
      await docker(['start', id], { signal })
      const { host, port } = addresses.get(name)!
      const part = opened.use(startExtension({ container: id, name, host: required.has(name) ? host : undefined, environment, signal, privateValues }))
      await part.within(10)(load, { settings: shelf.settings(name), standIn: crypto.randomUUID() })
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
  async function wait(failed?: boolean) {
    const issues = await Promise.all(parts.entries().map(async ([name, part]) => {
      try {
        const { problem, waitingSince } = await part.within(10)(quiet, { failed })
        if (problem) return part.problem(waitingSince ? `The app has waited for ${name} since step ${waitingSince}. ${problem}` : problem)
        // An app can exit or return 500 on a TLS refusal, before the case reaches its mailbox reading.
        if (failed && name === 'mail' && shelf.builtIn(name)) {
          await part.within(30)(read, { name: 'sent', as: 'visitor', input: {} })
        }
      } catch (error) {
        signal.throwIfAborted()
        return (error as Error).message
      }
    }))
    return ended() ?? issues.find(Boolean)
  }
  const resources = opened.move()
  return {
    network, addresses, origins, lookups: (): Lookup[] => [],
    // Why nobody would answer the app at an address that the recipe names.
    problem: (wanted: Set<string>) => wanted.values().map(name => failed.get(name)).find(Boolean),
    // The first one that has ended. From then on nothing that the app does can be held against it.
    ended, quiet: wait,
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
    hide: (value: string) => hidePrivate(value, privateValues),
    call: (name: string): Peer['call'] => part(name).within(30),
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  }
}
export type Services = Awaited<ReturnType<typeof openServices>>
