import { join } from 'node:path'
import { startup } from '@vostride/answers/startup'
import type { Attempt, Build, Lookup, Probe, Recipe, Stop } from '@vostride/protocol/base'
import type { Run, Seed } from '@vostride/protocol/facts'
import { openServices, type Services } from '../extensions/services.ts'
import type { Shelf } from '../extensions/shelf.ts'
import { fill, named, type Addresses } from '../fill.ts'
import { plain, redact } from '../plain.ts'
import { restore, RestoreError } from './data.ts'
import { DockerError } from './docker.ts'
import { hold } from './holder.ts'
import { launch, outOfSpace, type App } from './launch.ts'

type Setup = {
  run: { folder: string; shelf: Shelf; builds: Run['builds'] & { failing?: { folder: string } } }
  recipe: Recipe
  image: string
  signal: AbortSignal
}

type Start = Setup & { build: Build; attempt: Attempt; seed: Seed | undefined; data?: 'empty'; uses?: string[] }

async function beside({ run, recipe, image, signal, build, attempt, data, seed, uses }: Start, resources: AsyncDisposableStack) {
  // Keep the recipe's addresses the same as at the first start, even when a case adds a service.
  const names = [...named(recipe).union(new Set(uses))]
  const addresses: Addresses = new Map(names.map((name, i) => [name, { host: `127.0.0.${2 + i}`, port: 20_001 + i }]))
  const empty = data === 'empty'
  try {
    const holder = resources.use(await hold({
      run: run.folder, attempt, image: await run.shelf.image(signal), appImage: image, extensions: !!names.length, signal,
    }))
    if (!empty && seed) await restore(seed, holder.id, run.folder, signal)
    const services = names.length ? resources.use(await openServices({
      addresses, recipe, origins: [], shelf: run.shelf, run: run.folder, signal, holder, empty,
    })) : undefined
    function start(build: Build) {
      const source = run.builds[build]
      if (!source) throw new Error(`No saved build for ${build}`)
      return launch({ folder: join(run.folder, source.folder), run: run.folder, recipe, image, build, attempt, signal, holder, services })
    }
    return { start, services }
  } catch (error) {
    signal.throwIfAborted()
    if (!(error instanceof DockerError)) throw error
    const stop: Stop = {
      id: attempt.id.replace('a', 's'), attempt, build, stage: error instanceof RestoreError ? 'data' : 'create',
      command: recipe.start.map(word => fill(word, addresses)),
      cause: outOfSpace.test(error.message) ? 'disk' : 'docker', lastLines: redact(plain(error.message), recipe.environment).split('\n'),
    }
    return { stop }
  }
}

type Log = { add(fact: { kind: 'probe'; probe: Probe }): Promise<void> }

export async function prepareBuilds(setup: Setup & { run: Log; again?: () => Promise<void> }) {
  const { run, signal, again } = setup
  const probes: Probe[] = []
  let seed: Seed | undefined

  async function tryStart(id: string, build: Build, seeded: boolean): Promise<Probe> {
    const probe: Probe = { attempt: { id, purpose: 'start' }, build, ...(seeded && { data: 'seed' }) }
    await using resources = new AsyncDisposableStack()
    const room = await beside({ ...setup, build, attempt: probe.attempt, seed, data: seeded ? undefined : 'empty' }, resources)
    if (room.stop) return { ...probe, stop: room.stop }
    const opened = await room.start(build)
    if ('stop' in opened) probe.stop = opened.stop
    else {
      await using app = opened
      if (build === 'before' && !probes.length) {
        const saved = await app.saveSeed()
        if (saved && 'stop' in saved) probe.stop = saved.stop
        else seed = saved
      }
    }
    const lookups = room.services?.lookups()
    if (lookups?.length) probe.lookups = lookups
    return probe
  }

  async function check(seeded: boolean) {
    const offset = probes.length
    let found = startup([])
    while (found.next.length && !signal.aborted) {
      if (probes.length > offset) await again?.()
      const tries = await Promise.allSettled(
        found.next.map(async (build, index) => {
          const probe = await tryStart(`a${probes.length + index + 1}`, build, seeded)
          await run.add({ kind: 'probe', probe })
          return probe
        }),
      )
      const problem = tries.find((one) => one.status === 'rejected')
      if (problem && !signal.aborted) throw problem.reason
      probes.push(...tries.flatMap((one) => (one.status === 'fulfilled' ? one.value : [])))
      found = startup(probes.slice(offset))
    }
    return found
  }

  const empty = await check(false)
  if ((!seed && !run.shelf.seeds.size) || empty.next.length || probes.some(({ build, stop }) => build === 'before' && stop)) return { probes, seed, ...empty }
  const existing = await check(true)
  // Either can prove a regression, and the one without data is easier to see again. A successful update cannot clear a failed installation
  const broken = [empty, existing].find(({ result }) => result?.answer === 'broken')
  const { result } = broken ?? (empty.result?.answer === 'works' ? existing : empty)
  return { probes, seed, next: existing.next, result }
}

type Open = ActiveBuild | { stop: Stop }
export type ActiveBuild = App & AsyncDisposable & {
  readonly build: Build
  readonly services?: Services
  readonly origins: string[]
  lookups(): Lookup[]
  stopApp(): Promise<{ stop: Stop } | undefined>
  restart(): Promise<Open>
  update(target: Build): Promise<Open>
}

export async function openBuild(setup: Start): Promise<Open> {
  const end = new AbortController()
  const options = { ...setup, signal: AbortSignal.any([setup.signal, end.signal]) }
  let build = setup.build
  await using resources = new AsyncDisposableStack()
  const room = await beside(options, resources)
  if (room.stop) return { stop: room.stop }
  const { services, start } = room
  const first = await start(build)
  if ('stop' in first) return first
  let app = first
  let stopped = false
  resources.defer(() => app.close())
  const open = resources.move()
  let changing: Promise<Open> | undefined
  let closing: Promise<void> | undefined

  async function stopApp() {
    if (stopped) return
    const failure = await app.stopApp()
    await app.close()
    if (failure) return failure
    stopped = true
  }

  async function replace(target: Build) {
    const failure = await stopApp()
    if (failure) return failure
    const next = await start(target)
    if ('stop' in next) return next
    build = target
    app = next
    stopped = false
    return active
  }
  const update = (target: Build) => (changing = replace(target))
  const close = async () => {
    setup.signal.removeEventListener('abort', close)
    end.abort()
    await Promise.allSettled([changing])
    await (closing ??= open.disposeAsync())
  }
  setup.signal.addEventListener('abort', close, { once: true })
  const active: ActiveBuild = {
    get id() { return app.id },
    get build() { return build },
    services, origins: services?.origins ?? [], lookups: () => services?.lookups() ?? [],
    address: app.address,
    beginAction: (mark, since, step) => app.beginAction(mark, since, step),
    arrived: mark => app.arrived(mark),
    warnings: cause => app.warnings(cause),
    health: async probe => stopped ? { cause: 'app', lastLines: [], stopped: true } : await app.health(probe),
    stopApp,
    restart: () => update(build),
    update,
    close,
    [Symbol.asyncDispose]: close,
  }
  return active
}
