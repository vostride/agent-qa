import type { Failure, StepResult } from '@vostride/protocol/facts'
import type { App } from '../rooms/launch.ts'
import type { Refused } from '../rooms/proxy.ts'

type Evidence = {
  step?: number
  kept?: string[]
  place?: string
  after?: StepResult['after']
  status?: number
  uncertain?: boolean
  incomplete?: boolean
  final?: boolean
}

export async function diagnose(app: App, refused: Refused[], evidence: Evidence): Promise<Failure | undefined> {
  const { after, step, kept, uncertain } = evidence
  const missing = after?.notLoaded ?? []
  const host = new URL(app.address).host
  const blocked = missing.some(f => f.kind === 'blocked') || refused.some(f => f.address !== host)
  const unreachable = missing.some(f => f.kind === 'request') || refused.some(f => f.address === host)
  const failed = missing.find(f => f.kind === 'response' && f.status >= 500)
  const resource = failed?.kind === 'response' ? failed : undefined
  const response = [evidence, after, resource].find(item => item?.status && item.status >= 500)
  const status = response?.status
  const blank = after?.empty && after.scriptErrors?.length ? after.scriptErrors : undefined
  const probe = !status && !blank && (unreachable || !!uncertain)
  if (!status && !blank && !probe && !evidence.final && !(blocked && evidence.incomplete)) return

  const info = await app.health(probe)
  const where = { id: crypto.randomUUID(), step, kept }
  const place = response && 'path' in response ? response.path : evidence.place ?? after?.path ?? '/'
  const lost = probe && !info.status
  const serverError = status ?? (info.status && info.status >= 500 ? info.status : undefined)
  if (info.exitCode !== undefined || lost || serverError || blank) {
    if (info.cause === 'network') return { ...where, kind: 'network', place, details: 'The app could not reach a network dependency.' }
    if (info.cause !== 'app') return { ...where, kind: 'host', place, details: 'The app could not run (' + info.cause + ').' }
    if (info.exitCode !== undefined) {
      return { ...where, kind: 'exit', exitCode: info.exitCode, lastLines: info.lastLines, details: 'The app exited with code ' + info.exitCode + '.' }
    }
    if (serverError) return { ...where, kind: 'response', status: serverError, place: status ? place : '/', details: 'The app returned HTTP ' + serverError + '.' }
    if (lost) return { ...where, kind: 'no response', place, details: 'The app stopped answering. Its start page did not respond either.' }
  }
  if (blocked) return { ...where, kind: 'network', place, details: 'A request outside the app was blocked.' }
  if (blank) return { ...where, kind: 'empty page', place, scriptErrors: blank, details: 'The page was empty after a script failed.' }
  // An open tab remembers a missed poll even after a restart. Keep it on the page without discarding a completed action.
  if (unreachable && evidence.incomplete) return { ...where, kind: 'host', place, details: 'The connection failed but the app still answered.' }
}
