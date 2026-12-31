import { join } from 'node:path'
import type { Offers } from '@vostride/protocol/extension'
import { CannotBegin } from '../cannot-begin.ts'
import { findImage, withoutProxies } from '../rooms/docker.ts'
import { isolation } from '../rooms/launch.ts'
import { ownership } from '../rooms/owner.ts'
import { loadExtension } from './load.ts'

type Setup = { before: string, run: string, signal: AbortSignal, say?: (line: string) => void }
type Known = { problem?: string, code?: string, builtIn?: boolean, settings?: Record<string, string>, offers?: Offers }

// What an extension registers and no check calls yet. Nothing of it may be passed over in silence.
function unsupported({ searches, tracker, events }: Offers) {
  const name = Object.keys(searches).length ? 'registerSearch' : tracker ? 'registerTracker' : events.find(event => event === 'run_end')
  return name && `This version of vostride does not support “${name}”.`
}

// What a run can start beside the app. The extensions of the old build count for both builds, so that a change can't bend its own check.
export function openShelf({ before, run, signal, say = () => {} }: Setup) {
  const loading = new Map<string, Promise<void>>()
  const known = new Map<string, Known>()
  let image: Promise<string> | undefined
  const findNode = (signal: AbortSignal) => image ??= findImage('node:26-slim', signal, say)

  async function load(name: string) {
    const options = [
      '--label', `vostride.run=${run}`, '--label', `vostride.attempt=${crypto.randomUUID()}`, '--pull', 'never',
      ...await ownership(signal), ...isolation, ...withoutProxies,
    ]
    const found = await loadExtension({ folder: join(before, '.vostride'), name, options, image: await findNode(signal), signal })
    const problem = 'problem' in found ? found.problem : found.missing.join('\n') || unsupported(found.offers)
    known.set(name, { ...found, problem: problem && `Cannot load the extension “${name}” of the old build. ${problem}` })
  }
  async function program(name: string) {
    await loading.getOrInsertComputed(name, load)
    const { problem, code } = known.get(name)!
    if (problem) throw new CannotBegin(problem)
    return code!
  }
  return {
    program, image: findNode,
    settings: (name: string) => known.get(name)?.settings ?? {},
    offers: (name: string) => known.get(name)?.offers,
    builtIn: (name: string) => known.get(name)?.builtIn,
    problem: (name: string) => known.get(name)?.problem,
    // Loads all that the app needs, and names every mistake in them at once.
    async prepare(names: Set<string>) {
      const results = await Promise.allSettled([...names].map(program))
      signal.throwIfAborted()
      const problems = new Set(results.flatMap(result => result.status === 'rejected' ? (result.reason as Error).message : []))
      if (problems.size) throw new CannotBegin([...problems].join('\n'))
    },
  }
}
export type Shelf = ReturnType<typeof openShelf>
