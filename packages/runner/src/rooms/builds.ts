import { join } from 'node:path'
import { startup } from '@vostride/answers/startup'
import type { Attempt, Build, Lookup, Probe, Recipe, Stop } from '@vostride/protocol/base'
import type { Run, Seed } from '@vostride/protocol/facts'
import { openServices, type Services } from '../extensions/services.ts'
import type { Shelf } from '../extensions/shelf.ts'
import { named } from '../fill.ts'
import type { Data } from './data.ts'
import { launch, type App } from './launch.ts'

type Setup = {
  run: { folder: string; shelf: Shelf; builds: Run['builds'] & { failing?: { folder: string } } }
  recipe: Recipe
  image: string
  signal: AbortSignal
}

function start({ run, recipe, image, signal }: Setup, build: Build, attempt: Attempt, data?: Data, services?: Services) {
  const source = run.builds[build]
  if (!source) throw new Error(`No saved build for ${build}`)
  return launch({ folder: join(run.folder, source.folder), run: run.folder, recipe, image, build, attempt, data, signal, services })
}

// Those that the recipe leads the app to run beside every start, and those of a case beside its own attempts.
async function beside({ run, recipe, signal }: Setup, attempt: Attempt, uses: string[] = []) {
  // Keep the recipe's addresses the same as at the first start, even when a case adds a service.
  const names = [...named(recipe).union(new Set(uses))]
  return names.length ? await openServices({ names, recipe, origins: [], shelf: run.shelf, run: run.folder, attempt, signal }) : undefined
}

type Log = { add(fact: { kind: 'probe'; probe: Probe }): Promise<void> }

export async function prepareBuilds(setup: Setup & { run: Log; again?: () => Promise<void> }) {
  const { run, signal, again } = setup
  const probes: Probe[] = []
  let seed: Seed | undefined

  async function tryStart(id: string, build: Build, data?: Seed): Promise<Probe> {
    const probe: Probe = { attempt: { id, purpose: 'start' }, build, ...(data && { data: 'seed' }) }
    await using services = await beside(setup, probe.attempt)
    const opened = await start(setup, build, probe.attempt, data, services)
    if ('stop' in opened) probe.stop = opened.stop
    else {
      await using app = opened
      if (build === 'before' && !probes.length) {
        const saved = await app.saveSeed()
        if (saved && 'stop' in saved) probe.stop = saved.stop
        else seed = saved
      }
    }
    const lookups = services?.lookups()
    if (lookups?.length) probe.lookups = lookups
    return probe
  }

  async function check(data?: Seed) {
    const offset = probes.length
    let found = startup([])
    while (found.next.length && !signal.aborted) {
      if (probes.length > offset) await again?.()
      const tries = await Promise.allSettled(
        found.next.map(async (build, index) => {
          const probe = await tryStart(`a${probes.length + index + 1}`, build, data)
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

  const empty = await check()
  if (!seed || empty.next.length || probes.some(({ build, stop }) => build === 'before' && stop)) return { probes, seed, ...empty }
  const existing = await check(seed)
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
  restart(): Promise<Open>
  update(target: Build): Promise<Open>
}

export async function openBuild(setup: Setup & { build: Build; attempt: Attempt; seed: Seed | undefined; data?: 'empty'; uses?: string[] }): Promise<Open> {
  const { attempt, seed, data, uses } = setup
  const end = new AbortController()
  const options = { ...setup, signal: AbortSignal.any([setup.signal, end.signal]) }
  let build = setup.build
  await using resources = new AsyncDisposableStack()
  const services = resources.use(await beside(options, attempt, uses))
  const first = await start(options, build, attempt, data === 'empty' ? undefined : seed, services)
  if ('stop' in first) return first
  let app = first
  const open = resources.move()
  let changing: Promise<Open> | undefined

  async function replace(target: Build) {
    await using previous = app
    const source = await previous.stopForCopy()
    if ('stop' in source) return source
    const next = await start(options, target, attempt, source, services)
    if ('stop' in next) return next
    build = target
    app = next
    return active
  }
  const update = (target: Build) => (changing = replace(target))
  const close = async () => {
    end.abort()
    await Promise.allSettled([app.close(), changing])
    await open.disposeAsync()
  }
  const active: ActiveBuild = {
    get id() { return app.id },
    get build() { return build },
    services, origins: services?.origins ?? [], lookups: () => services?.lookups() ?? [],
    address: app.address,
    beginAction: (mark, since) => app.beginAction(mark, since),
    arrived: mark => app.arrived(mark),
    warnings: cause => app.warnings(cause),
    health: probe => app.health(probe),
    restart: () => update(build),
    update,
    close,
    [Symbol.asyncDispose]: close,
  }
  return active
}
