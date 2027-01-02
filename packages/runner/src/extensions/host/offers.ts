import { Name, type Offers } from '@vostride/protocol/extension'
import { address } from '../address.ts'
import { explain, place } from './explain.ts'

export type Part = { description: string, parameters?: Record<string, string>, execute(input: Record<string, string>, test: object): unknown }
type Start = (start: { port: number, folder: string, app: { url: string, data: string } }) => unknown
type End = (run: object) => unknown
type Search = { description: string, execute(change: object): unknown }
type Tracker = { open(bug: object): unknown, close(ticket: object): unknown }
type Given = { settings: Record<string, string>, standIn: string }

export function unavailable(name: string): never {
  throw new Error(`This version of vostride does not support “${name}”`)
}

const isText = (value: unknown) => typeof value === 'string' && value.trim() !== ''

function checkFields(what: string, part: object, known: string[]) {
  const other = Object.keys(part ?? {}).find(field => !known.includes(field))
  if (other) throw new Error(`${what} has “${other}”, and vostride only knows ${known.join(', ')}`)
}

// Everything that an extension registers. Its editor would show most mistakes, but nobody has to use one.
export function offers() {
  const readings = new Map<string, Part>()
  const steps = new Map<string, Part>()
  const searches = new Map<string, Search>()
  const settings = new Map<string, { description: string, place: string }>()
  const keys = new Map<string, { address: string, description: string }>()
  const starts: { begin: Start, missing: Error }[] = []
  const ends: End[] = []
  let tracker: Tracker | undefined

  function check(kind: string, all: Map<string, unknown>, name: string, description: unknown) {
    if (!isText(name)) throw new Error(`Give the ${kind} its name first, such as register${kind[0]!.toUpperCase()}${kind.slice(1)}('name', …)`)
    // Cases and variables name the others.
    if (all !== searches && all !== settings && !Name.safeParse(name).success) {
      throw new Error(`“${name}” is no name for a ${kind}. Use small letters and digits, with single hyphens between them`)
    }
    if (all.has(name)) throw new Error(`There is already a ${kind} “${name}”`)
    if (!isText(description)) throw new Error(`The ${kind} “${name}” needs a description`)
  }
  const register = <T extends Part | Search>(kind: string, all: Map<string, T>, fields: string[]) => (name: string, part: T) => {
    check(kind, all, name, part?.description)
    checkFields(`The ${kind} “${name}”`, part, fields)
    if (typeof part.execute !== 'function') throw new Error(`The ${kind} “${name}” needs a function called execute`)
    if ('parameters' in part) {
      const { parameters = {} } = part
      if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)
        || !Object.entries(parameters).every(([key, description]) => isText(key) && isText(description))) {
        throw new Error(`Give each input of “${name}” a name and a description, such as parameters: { day: 'The day, such as 2027-01-15' }`)
      }
    }
    all.set(name, part)
  }

  // Calls the function of an extension and lists what it has registered. Nobody would hear of a part that comes later.
  async function load(begin: (vostride: object) => unknown, { settings: values, standIn }: Given): Promise<Offers> {
    const filled = (name: string) => Object.hasOwn(values, name)
    const unfilled = () => settings.entries().find(([name]) => !filled(name))
    const vostride = {
      on(event: string, handler: Start | End) {
        if (event !== 'test_start' && event !== 'run_end') throw new Error(`There is no event “${event}”, only test_start and run_end`)
        if (typeof handler !== 'function') throw new Error(`Give ${event} a function`)
        if (event === 'run_end') ends.push(handler as End)
        // Keep the line where the service was registered, in case it never listens.
        else starts.push({ begin: handler, missing: new Error('Nothing is listening at its address. Listen on the port that test_start gives you, without a host.') })
      },
      registerKey(name: string, to: string, description: string) {
        check('key', keys, name, description)
        let at = to
        try {
          at = address(to ?? '').origin
        } catch (error) {
          // It can come from a setting that nobody has filled in yet.
          if (!unfilled()) throw error
        }
        keys.set(name, { address: at, description })
        return `vostride-${standIn}-${name}`
      },
      registerReading: register('reading', readings, ['description', 'parameters', 'execute']),
      registerSearch: register('search', searches, ['description', 'execute']),
      registerSetting(name: string, description: string) {
        check('setting', settings, name, description)
        settings.set(name, { description, place: place(new Error().stack) ?? '' })
        return filled(name) ? values[name]! : ''
      },
      registerStep: register('step', steps, ['description', 'parameters', 'execute']),
      registerTracker(both: Tracker) {
        if (tracker) throw new Error('There is already a tracker')
        checkFields('The tracker', both, ['open', 'close'])
        if (typeof both?.open !== 'function' || typeof both.close !== 'function') throw new Error('The tracker needs the functions open and close')
        tracker = both
      },
    }
    let over = false
    try {
      await begin(new Proxy(vostride, {
        get(all, name: keyof typeof vostride) {
          if (over && name in all) throw new Error(`Call vostride.${name} while the extension loads, and not in a handler`)
          return name in all || !String(name).startsWith('register') ? all[name] : unavailable(name)
        },
      }))
    } catch (error) {
      const [name, setting] = unfilled() ?? []
      if (!setting) throw error
      // It can be a mistake of its own, or come from the missing value.
      throw new Error(`${explain(error)}. And “${name}” has no value in .vostride/settings.json yet (${setting.place})`, { cause: error })
    }
    over = true
    const parts = (all: Map<string, Part>) => Object.fromEntries(all.entries().map(([name, { description, parameters = {} }]) => [name, { description, parameters }]))
    return {
      readings: parts(readings), steps: parts(steps),
      searches: Object.fromEntries(searches.entries().map(([name, { description }]) => [name, { description }])),
      events: [...(starts.length ? ['test_start' as const] : []), ...(ends.length ? ['run_end' as const] : [])],
      endCount: ends.length, tracker: !!tracker, settings: Object.fromEntries(settings), keys: Object.fromEntries(keys),
    }
  }
  return { readings, steps, starts, searches, ends, get tracker() { return tracker }, load }
}
export type Extension = ReturnType<typeof offers>
