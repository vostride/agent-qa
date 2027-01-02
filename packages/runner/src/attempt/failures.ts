import type { Cause } from '@vostride/protocol/base'
import type { Failure, StepResult } from '@vostride/protocol/facts'
import type { ActiveBuild } from '../rooms/builds.ts'
import type { App } from '../rooms/launch.ts'
import type { People } from '../rooms/proxy.ts'

type Evidence = {
  as?: string
  method?: string
  step?: number
  kept?: string[]
  place?: string
  after?: StepResult['after']
  status?: number
  uncertain?: boolean
  handlerFailed?: boolean
  incomplete?: boolean
  final?: boolean
  // Who acted at the same moment
  partner?: string
}

// All requests that run at the same time write into one log. So the failed one is sent again alone, and then the others.
// If it fails again without such a line and the others bring the line back, it was theirs and explains nothing.
// Only for an attempt that has failed: its actions happen twice, and nobody can use the app any more
async function printedByOthers(app: App, people: People, path: string, status: number, cause: Cause, { as, method }: Evidence) {
  // Resolved against the address, a path like “//desks” would name another computer.
  const { pathname, search } = new URL(app.address + path)
  const all = [...people.exchanges]
  const matches = all.filter(e => e.as === as && e.path === pathname + search && e.status === status && (!method || e.method === method))
  // Chromium marks navigations as documents. Its background fetches have a destination too, unlike the API client.
  const [failed, another] = matches.length > 1 ? matches.filter(e => e.destination === (method ? undefined : 'document')) : matches
  if (!failed || another || all.length === 1) return false
  await people.shutOut()
  if (!await app.arrived(people.mark())) return false
  // A server can report a failed lookup only once, even if later requests still return 503.
  const warnings = app.warnings(cause)
  app.beginAction(people.mark())
  const [alone] = await people.askAgain([failed], 15)
  if (alone !== status || !await app.arrived(people.mark()) || (await app.health(false)).cause !== 'app') return false
  const explained = () => app.warnings(cause) >= warnings
  let others = all.filter(e => e !== failed)
  // A new failure on replay can add a warning that the original request never printed.
  // Try again without changed replies. A cut-off poll can also finish this time, so leave it after half the time.
  for (const share of [1, 0.5]) {
    app.beginAction(people.mark())
    const replies = await people.askAgain(others, 5, explained, share)
    await app.arrived(people.mark())
    if (others.every((e, i) => e.status === replies[i])) return (await app.health(false)).cause === cause && explained()
    others = others.filter((e, i) => !e.status || e.status === replies[i])
    if (!others.length) break
  }
  return false
}

export async function diagnose(app: App & Pick<ActiveBuild, 'services'>, people: People, evidence: Evidence): Promise<Failure | undefined> {
  const { after, step, kept, uncertain, partner } = evidence
  const { theirs = [], refused = [] } = Object.groupBy(people.refused.splice(0), r => r.person === partner ? 'theirs' : 'refused')
  people.refused.push(...theirs)
  const missing = after?.notLoaded ?? []
  const host = new URL(app.address).host
  const blocked = missing.some(f => f.kind === 'blocked') || refused.some(f => f.address !== host)
  const unreachable = missing.some(f => f.kind === 'request') || refused.some(f => f.address === host)
  const response = [evidence, after].find(item => item?.status && item.status >= 500)
  const status = response?.status
  const blank = after?.empty && after.scriptErrors?.length ? after.scriptErrors : undefined
  // A handler can have called the start page itself. Check the container without repeating that request.
  const probe = !evidence.handlerFailed && !status && !blank && (unreachable || !!uncertain)
  const where = { id: crypto.randomUUID(), step, kept }
  const ended = app.services?.ended()
  if (ended) return { ...where, kind: 'extension', details: ended }
  // What the page asks for in the background can fail because an extension did.
  const background = !!app.services && missing.some(f => f.kind === 'response' && f.status >= 500)
  const failed = !!status || !!blank || probe || background || !!evidence.handlerFailed
  if (!failed && !evidence.final && !(blocked && evidence.incomplete)) return

  // The line that explains an answer can arrive after it
  await app.arrived(people.mark())
  const info = await app.health(probe)
  const problem = await app.services?.quiet(failed || info.exitCode !== undefined)
  if (problem) return { ...where, kind: 'extension', details: problem }
  if (info.stopped) return
  const place = response && 'path' in response ? response.path : evidence.place ?? after?.path ?? '/'
  const lost = probe && !info.status
  const serverError = status ?? (info.status && info.status >= 500 ? info.status : undefined)
  let { cause } = info
  // Never send a request again to a service that could charge somebody twice. Alone it also can't repeat what two people did together.
  if (!app.services && !partner && status && info.exitCode === undefined && cause !== 'app' && await printedByOthers(app, people, place, status, cause, evidence)) cause = 'app'
  if (info.exitCode !== undefined || lost || serverError || blank) {
    if (cause === 'network') return { ...where, kind: 'network', place, details: 'The app could not reach a network dependency.' }
    if (cause !== 'app') return { ...where, kind: 'host', place, details: 'The app could not run (' + cause + ').' }
    if (info.exitCode !== undefined) {
      return { ...where, kind: 'exit', exitCode: info.exitCode, lastLines: info.lastLines, details: 'The app exited with code ' + info.exitCode + '.' }
    }
    if (serverError) return { ...where, kind: 'response', status: serverError, place: status ? place : '/', details: 'The app returned HTTP ' + serverError + '.' }
    if (lost) return { ...where, kind: 'no response', place, details: 'The app stopped answering. Its start page did not respond either.' }
  }
  if (blocked && (blank || evidence.incomplete || evidence.final)) {
    return { ...where, kind: 'network', place, details: 'A request outside the app was blocked.' }
  }
  if (blank) return { ...where, kind: 'empty page', place, scriptErrors: blank, details: 'The page was empty after a script failed.' }
  // An open tab remembers a missed poll even after a restart. Keep it on the page without discarding a completed action.
  if (unreachable && evidence.incomplete) return { ...where, kind: 'host', place, details: 'The connection failed but the app still answered.' }
}
