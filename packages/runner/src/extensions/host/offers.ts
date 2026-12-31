import { Name, type Offers } from '@vostride/protocol/extension'

export type Part = { description: string, parameters?: Record<string, string>, execute(input: Record<string, string>, test: object): unknown }
type Start = (start: { port: number, folder: string, app: { url: string } }) => unknown

export function unavailable(name: string): never {
  throw new Error(`This version of vostride does not support “${name}”.`)
}

// What an extension gets, and what it has registered.
export function offers() {
  const readings = new Map<string, Part>()
  const steps = new Map<string, Part>()
  const starts: { begin: Start, missing: Error }[] = []
  const register = (kind: string, all: Map<string, Part>) => (name: string, part: Part) => {
    if (!Name.safeParse(name).success) throw new Error(`“${name}” is no name for a ${kind}. Use small letters and digits, with single hyphens between them`)
    if (all.has(name)) throw new Error(`There is already a ${kind} “${name}”`)
    if (!part?.description || typeof part.execute !== 'function') throw new Error(`The ${kind} “${name}” needs a description and execute`)
    all.set(name, part)
  }
  const vostride = {
    on(event: string, handler: Start) {
      if (event !== 'test_start') throw new Error(`There is no event “${event}”`)
      if (typeof handler !== 'function') throw new Error('Give test_start a function.')
      // Keep the line where the service was registered, in case it never listens.
      starts.push({ begin: handler, missing: new Error('Nothing is listening at its address. Listen on the port that test_start gives you, without a host.') })
    },
    registerReading: register('reading', readings),
    registerStep: register('step', steps),
    get registerKey() { return unavailable('registerKey') },
    get registerSearch() { return unavailable('registerSearch') },
    get registerSetting() { return unavailable('registerSetting') },
    get registerTracker() { return unavailable('registerTracker') },
  }
  const shown = (all: Map<string, Part>) =>
    Object.fromEntries(all.entries().map(([name, { description, parameters = {} }]) => [name, { description, parameters }]))
  function list(): Offers {
    return {
      readings: shown(readings), steps: shown(steps), events: starts.length ? ['test_start'] : [],
      searches: {}, tracker: false, settings: {}, keys: {},
    }
  }
  return { vostride, readings, steps, starts, list }
}
export type Extension = ReturnType<typeof offers>
