import { isDeepStrictEqual } from 'node:util'
import { http } from '@vostride/protocol/after'
import { load, type Offers } from '@vostride/protocol/extension'
import { handle, type Peer } from '@vostride/protocol/talk'
import { options } from '../rooms/holder.ts'
import { openHttp, type Through } from './http.ts'
import { CallbackError, startExtension } from './process.ts'
import { openRoom, type Program } from './room.ts'

type Setup = {
  project: string, run: string, name: string, code: Program, settings: Record<string, string>, offers: Offers,
  image: string, signal: AbortSignal
}

// Keep one of these for the extension through the run. Each action gets a fresh, disconnected container.
export function outside({ project, run, name, code, settings, offers, image, signal }: Setup) {
  const { route, refused } = openHttp({ project, extension: name, keys: offers.keys })
  return (through: Through): Peer['call'] => async (method, params, until) => {
    const stop = new AbortController()
    const lifetime = AbortSignal.any([signal, stop.signal, ...until ? [until] : []])
    const standIn = crypto.randomUUID()
    let active = false
    let failure: unknown
    const handler = handle(http, async (input, context) => {
      if (!active) throw new CallbackError('There is no active reporting call.')
      try {
        return await route(input, standIn, through, AbortSignal.any([lifetime, context.signal]))
      } catch (error) {
        failure ??= error
        throw error
      }
    })
    const flags = await options(run, { id: crypto.randomUUID() }, lifetime)
    await using room = await openRoom({ code, options: [...flags, '--user', 'node', '--network', 'none'], image, signal: lifetime })
    await using part = startExtension({ container: room.id, name, signal: lifetime, environment: {}, role: 'after', handlers: [handler] })
    const actual = await part.within(10)(load, { settings, standIn })
    if (!isDeepStrictEqual(actual, offers)) throw new Error(part.problem('Register the same things after a run as when loading the extension.'))
    active = true
    try {
      const result = await part.within(30)(method, params)
      if (failure) throw failure
      const reason = refused()
      if (reason) throw new Error(part.problem(reason))
      return result
    } catch (error) {
      // The extension hears only of an internal error. Whoever called it needs to know which one.
      throw failure === undefined || failure instanceof CallbackError ? error : failure
    } finally {
      active = false
      stop.abort()
    }
  }
}
