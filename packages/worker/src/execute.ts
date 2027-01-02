import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { scan } from '@vostride/engine/accessibility'
import { act, clickable, file, type Observation as PageObservation, type Timing } from '@vostride/engine/actions'
import { pageState, person, tabFor, type Look, type Person } from '@vostride/engine/context'
import type { AppRead, AppStep, PageStep } from '@vostride/protocol/cases'
import type { Begin, LateInput, LateReply, LookParams, LookResult, Reading, ReadParams, StepParams, StepReply, StepResult } from '@vostride/protocol/worker'
import { cellFor, columns, created, linkFor, rowsBefore, select, targets, type Creation, type SavedResult, type Selection } from './readings.ts'
import { many, pageProblem, read, unread } from './readings/common.ts'
import { requests } from './requests.ts'

type Action = Extract<AppStep, { as: string }>
type Wait = Extract<AppStep, { do: 'wait' }>
type PageRead = Exclude<AppRead, { result: string }>
type Observation = {
  selection: Selection
  view?: Look
  kept?: string[]
  blockedBy?: string
  interrupted?: StepResult
  place: string
  record: string
}

function failed(after: NonNullable<StepResult['after']>) {
  return (after.status ?? 0) >= 400 || !!after.scriptErrors?.length || !!after.notLoaded?.length
}

function recordOf({ in: scope }: { in?: { heading?: string; record?: string } }) {
  return scope?.record ?? scope?.heading ?? ''
}

function fields(reading: AppRead) {
  if ('column' in reading) return [reading.column].flat()
  if ('term' in reading) return [reading.term]
  if ('lines' in reading) return ['lines']
  if ('header' in reading) return ['header']
  if ('result' in reading) return [reading.field]
  return [reading.field ?? (reading.name?.trim() ? reading.name : reading.role)]
}

function describe(selection: Selection) {
  if ('reason' in selection && selection.reason) return selection.reason
  if (selection.state !== 'read') return selection.state
  const value = selection.value.trim()
  // A string is compared as displayed. Numbers keep their original digits.
  return value.startsWith('"') ? JSON.parse(value) as string : value
}

export function execute(browser: Parameters<typeof person>[0], settings: Begin, signal: AbortSignal) {
  const { attempt, build, address, folder } = settings
  const people = new Map<string, Promise<Person>>()
  const results = new Map<string, SavedResult & { place: string }>()
  const creations = new Map<string, Creation>()
  const pending = new Set<string>()
  const scanned = new WeakMap<Awaited<ReturnType<typeof tabFor>>, number>()
  let files = 0

  function client(as: string) {
    return people.getOrInsertComputed(as, () => person(browser, { ...settings.people[as]!, address, signal }))
  }

  async function save(name: string, bytes: Uint8Array) {
    await writeFile(join(folder, name), bytes, { flag: 'wx', signal })
    return name
  }

  async function picture(who: Person, tab: string | undefined, kind: string, until?: AbortSignal) {
    const bytes = await who.picture(tab, until)
    return save(kind + '-' + ++files + '.png', bytes)
  }

  async function accessibility(who: Person, { as, tab }: { as: string, tab?: string }, path: string, reading?: 'page' | 'download') {
    // Nobody compares the pages of a control.
    if (attempt.purpose === 'control') return
    const page = await tabFor(who, tab)
    const visits = page.visits()
    if (reading === 'page' && scanned.get(page) === visits) return
    const { scan: result, picture } = await scan(who, { as, tab, path, signal })
    scanned.set(page, visits)
    if (reading === 'download') result.afterDownload = true
    if (picture) result.kept = [await save('accessibility-' + ++files + '.png', picture)]
    return result
  }

  function creation(value: string) {
    const matches = creations.values().filter(item => item.value === value).toArray()
    return matches.length > 1 ? many : matches[0]
  }

  async function download(who: Person, view: Look, reading: Extract<AppRead, { file: string }>, until?: AbortSignal): Promise<Observation> {
    const made = creation(reading.file)
    const page = { view, place: view.path }
    if (!made || 'state' in made) {
      return { ...page, record: reading.file, selection: made ?? unread('No created row has this key.') }
    }
    const record = made.name + ' ' + made.value
    const link = linkFor(view, made, reading)
    if ('state' in link) return { ...page, record, selection: link }

    // Only the worker chooses a name. A cancelled save must not leave a partial CSV behind.
    const name = 'download-' + ++files + '.csv'
    const path = join(folder, name)
    let complete = false
    try {
      const reply = await file(who, link, path, reading.tab, until)
      if (reply.result.outcome !== 'done') {
        return { ...page, record, view: reply.view ?? view, selection: unread(reply.result.because),
          blockedBy: reply.result.blockedBy, interrupted: reply.result.outcome === 'unknown' ? reply.result : undefined }
      }
      complete = true
      const selection = columns(await readFile(path, { signal }), reading)
      return { ...page, record, selection, kept: [name], view: reply.view ?? view }
    } finally {
      if (!complete) await rm(path, { force: true })
    }
  }

  async function onPage(who: Person, view: Look, reading: PageRead, until?: AbortSignal): Promise<Observation> {
    if ('file' in reading) return download(who, view, reading, until)
    const page = { view, place: view.path, record: recordOf(reading) }
    if (!('role' in reading) || reading.field !== 'clickable') return { ...page, selection: select(reading, view) }
    const nodes = targets(view, reading)
    if (!Array.isArray(nodes)) return { ...page, selection: nodes }
    try {
      // Each check scrolls to its control and restores the tab before the next one.
      const checks = await Array.fromAsync(nodes, node => {
        until?.throwIfAborted()
        return clickable(who, node, reading.tab)
      })
      const values = checks.map(item => item.clickable)
      return { ...page, selection: read(reading.all ? values : values[0]), blockedBy: checks.find(item => item.blockedBy)?.blockedBy }
    } catch {
      signal.throwIfAborted()
      return { ...page, selection: unread(until?.aborted ? 'The check did not finish.' : 'The control changed while checking it.') }
    }
  }

  async function observe(who: Person, reading: AppRead, open: boolean, until?: AbortSignal): Promise<Observation> {
    if ('result' in reading) {
      const saved = results.get(reading.result)
      if (!saved || saved.as !== reading.as || (saved.tab ?? 'main') !== (reading.tab ?? 'main') ||
          (saved.body !== undefined) !== (reading.field === 'body' || reading.field === 'status')) {
        throw new Error('No matching result for this person and tab')
      }
      return { selection: select(reading, results), place: saved.place, record: 'result ' + reading.result, kept: saved.result.kept }
    }
    if (open && reading.path) {
      const { result, view } = await act(who, { do: 'open', as: reading.as, tab: reading.tab, path: reading.path }, until)
      if (result.outcome !== 'done' || !view) {
        const reason = result.outcome === 'done' ? 'The page could not be read.' : result.because
        return { view, place: reading.path, record: recordOf(reading), interrupted: result,
          selection: until?.aborted && view ? select(reading, view) : unread(reason) }
      }
      return onPage(who, view, reading, until)
    }
    return onPage(who, await who.look(reading.tab, until), reading, until)
  }

  async function wait(who: Person, action: Wait, until: AbortSignal): Promise<StepResult> {
    const { as, tab } = action
    const reading = action.reading ?? { as, tab, in: { record: action.row! }, column: action.column! }
    if (reading.as !== as || (reading.tab ?? 'main') !== (tab ?? 'main')) {
      throw new Error('Wait for a reading in the same tab')
    }
    // A created row must match its original key column, table and page. Other rows can use any unique cell.
    const row = action.row ? creation(action.row) : undefined
    const place = 'in' in reading && reading.in
    const record = place && 'record' in place && place.record
    const where = record ? ` in “${record}”` : ''
    const timeout = { outcome: 'unknown', mismatch: true, because: `Timed out after 15 seconds waiting for “${action.is}”${where}.` } as const
    let first: string | undefined
    for (;;) {
      let item: Observation
      if (!row) item = await observe(who, reading, first === undefined, until)
      else {
        const view = await who.look(tab, until)
        const selection = 'state' in row ? row : cellFor(view, row, action.column!)
        item = { view, selection, place: view.path, record: action.row! }
      }
      const { view, selection, kept, blockedBy } = item
      first ??= view?.text
      const observed = describe(selection)
      const changed = ('path' in reading && !!reading.path) || first !== view?.text
      const evidence = { observed, after: view && pageState(view), changed, kept, blockedBy }
      signal.throwIfAborted()
      if (until.aborted) return { ...evidence, ...timeout }
      if (item.interrupted) return {
        ...evidence, outcome: 'unknown', because: observed,
        mismatch: item.interrupted.outcome === 'unknown' ? item.interrupted.mismatch : undefined,
      }
      if (selection.state === 'read') {
        if (observed === action.is) return { ...evidence, outcome: 'done' }
        if (observed === action.fail) return { ...evidence, outcome: 'not sent', because: 'The wait reached “' + observed + '”.' }
      }
      // A refused form or a missed resource can leave the first value still to come.
      // A refused navigation already gives a reason on the selection.
      const pageFailed = view && ((view.status ?? 0) >= 500 || view.scriptErrors.length && pageProblem(view))
      // A named result or a finished download cannot change. Never send an action again to poll it.
      if (!view || kept || selection.state === 'more than one' || (selection.state === 'not there' && selection.reason) ||
          (selection.state === 'not read' && (pageFailed || 'file' in reading))) {
        const reason = 'reason' in selection && selection.reason
        return { ...evidence, outcome: 'not sent', because: reason || `Could not wait for “${action.is}”${where}. Observed ${observed}.` }
      }
      try {
        await setTimeout(100, undefined, { signal: until })
      } catch {
        signal.throwIfAborted()
        return { ...evidence, ...timeout }
      }
    }
  }

  // These names belong to the whole attempt, even while the other person is still waiting for an answer.
  function reserve(kind: 'result' | 'binding', name?: string) {
    if (!name) return
    const key = kind + ' ' + name
    const saved = kind === 'result' ? results : creations
    if (saved.has(name) || pending.has(key)) throw new Error('Duplicate ' + kind)
    pending.add(key)
    return { [Symbol.dispose]() { pending.delete(key) } }
  }

  function claim(names: DisposableStack, action: Action) {
    if ('result' in action) names.use(reserve('result', action.result))
    if (action.do === 'click') names.use(reserve('binding', action.makes?.name))
  }

  async function step(action: Action, privateInput?: StepParams['privateInput'], acting?: Timing['acting'], twice?: true): Promise<StepReply> {
    using names = new DisposableStack()
    claim(names, action)
    const timing = acting && requests(acting)
    const result = await perform(action, privateInput, timing, twice)
    return timing ? { ...result, ...timing.evidence } : result
  }

  async function perform(action: Action, privateInput?: StepParams['privateInput'], timing?: ReturnType<typeof requests>, twice?: true): Promise<StepReply> {
    const { as, tab } = action
    const who = await client(as)
    if (action.do === 'request') {
      if (tab && tab !== 'main') await tabFor(who, tab)
      if (timing) await timing.direct(action.method, new URL(action.path, address))
      let reply
      try {
        reply = await who.request(action, !!timing)
      } catch {
        signal.throwIfAborted()
        return { outcome: 'unknown', changed: false, because: 'The app did not finish answering the request.' }
      }
      const name = await save('response-' + ++files + '.body', reply.body)
      const result: StepResult = { outcome: 'done', changed: false, status: reply.status, kept: [name] }
      if (action.result) results.set(action.result, { as, tab, result, body: reply.body, place: action.method + ' ' + action.path })
      return result
    }

    if (action.do === 'wait') {
      const until = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
      return keep(who, action, await wait(who, action, until), { until })
    }
    const input = await pageAction(who, { step: action, privateInput }, timing, twice)
    return keep(who, action, input.finish())
  }

  async function pageAction(who: Person, { step: action, privateInput }: LateInput, timing?: Timing, twice?: true) {
    const before = action.do === 'click' && action.makes ? await who.look(action.tab) : undefined
    const rows = before && action.do === 'click' ? rowsBefore(before, action) : undefined
    const unfit = Array.isArray(rows) ? undefined : rows
    const observation: PageObservation = unfit ? { view: before, result: {
      outcome: 'not sent', because: 'Nothing was clicked, because a new row could not be identified: ' + describe(unfit),
      after: pageState(before!), changed: false,
    } } : await act(who, { ...action, privateInput, timing, twice })

    // A held reply can still add the new row or change the form outcome.
    function finish(reply = observation, beforeDelivery?: Look) {
      let result = reply.result
      // A missing control or option can be new. A missing heading, a cover or an incomplete page proves nothing.
      if (result.outcome === 'not sent' && 'role' in action) {
        const found = build === 'before' && !result.changed && reply.view ? targets(reply.view, action) : undefined
        if (!Array.isArray(found)) {
          // Without a section around it, the page is the place, and the runner compares it with that of the new build.
          result.absentUnder = found?.state === 'not there' && !found.reason ? found.anchor ?? reply.view!.path : undefined
        }
      }
      const compared = result.outcome === 'not sent'
        ? attempt.purpose === 'before' && result.absentUnder
        : attempt.purpose === 'first' || attempt.purpose === 'again'
      if (!compared) delete result.optionKeys
      if (before && action.do === 'click' && result.outcome === 'done') {
        const during = observation.view && beforeDelivery && { start: observation.view, end: beforeDelivery }
        const made = reply.view ? created(before, reply.view, action, during) : unread('The table could not be read after the click.')
        if ('state' in made) {
          const { form, ...details } = result
          result = { ...details, outcome: 'unknown', mismatch: true, because: 'Could not identify one new row: ' + describe(made) }
        } else {
          creations.set(made.name, made)
          result.made = { [made.name]: made.value }
        }
      }
      if (attempt.purpose === 'look' && result.outcome === 'unknown' && Array.isArray(rows)) {
        // A case can identify a row by any stable cell, even if the visit chose another key.
        const names = rows.values().flatMap(row => row.children).flatMap(cell => [cell.text, cell.name])
        result.originalRecords = [...new Set(names.filter(name => name.trim()))]
      }
      if ('result' in action && action.result && result.outcome === 'done') {
        results.set(action.result, {
          as: action.as, tab: action.tab, result, dialogForCheck: reply.dialogForCheck, place: action.do + ' ' + result.after!.path,
        })
      }
      return result
    }
    return { observation, finish }
  }

  async function keep(who: Person, action: PageStep | Wait, result: StepReply, options: { until?: AbortSignal, scan?: boolean } = {}) {
    const { tab } = action
    if (result.after && (result.outcome !== 'done' || result.form?.outcome === 'refused' ||
        ('deciding' in action && action.deciding) || failed(result.after))) {
      result.kept = [...result.kept ?? [], await picture(who, tab, 'step', options.until)]
    }
    // Changing a colour can leave the text and document identity unchanged.
    if (options.scan !== false && result.after && (result.changed || result.outcome === 'done' || (result.outcome === 'not sent' && result.absentUnder))) {
      result.scan = await accessibility(who, action, result.after.path)
    }
    return result
  }

  async function late(inputs: LateInput[]): Promise<LateReply> {
    using names = new DisposableStack()
    for (const input of inputs) claim(names, input.step)
    const start = inputs[0]!
    const { as, tab, do: verb } = start.step
    const who = await client(as)
    const { late } = await tabFor(who, tab, verb === 'open')
    const replies: StepReply[] = []
    late.hold()
    try {
      const first = await pageAction(who, start)
      replies.push(first.observation.result)
      const held = late.pass()
      let waiting = true
      let readable = true
      let last: Look | undefined
      let timing: LateReply['timing']
      async function release() {
        if (!waiting) return
        waiting = false
        let arrival
        try {
          arrival = await late.arrive()
        } catch {
          signal.throwIfAborted()
          readable = false
          const { result } = first.observation
          if (result.outcome === 'done') {
            const { form, visibleInput, ...details } = result
            replies[0] = { ...details, outcome: 'unknown', because: 'The browser could not finish delivering the answer.' }
          }
          return
        }
        const reply = arrival.first ?? first.observation
        const result = first.finish(reply, arrival.timing === 'late' ? last : undefined)
        // A late reply can take the tab outside the app. Keep the steps even when we cannot take a final picture.
        readable = !!reply.view
        const { requested, live } = first.observation
        const visit = verb === 'open' || verb === 'reload' || verb === 'back'
        timing = arrival.timing
        if (!held && !visit && (result.loaded || !requested && !live)) timing = 'waited'
        // If another action has already run, the final scan belongs to that action.
        if (readable) await keep(who, start.step, result, { scan: replies.length === 1 })
        replies[0] = live && !timing ? { ...result, live: true } : result
      }

      if (!held) {
        await release()
        late.pass()
      }
      for (const input of inputs.slice(1)) {
        if (replies.at(-1)!.outcome !== 'done') break
        let next = await pageAction(who, input)
        if (waiting && next.observation.retryable) {
          await release()
          if (timing && replies[0]!.outcome === 'done') {
            // The control was unavailable. Give the retry its own wait for a debounced request.
            late.pass()
            next = await pageAction(who, input)
            timing = 'waited'
          }
        }
        const result = next.finish()
        last = next.observation.view
        replies.push(result)
        if (result.outcome !== 'done' || replies.length === inputs.length) break
        await keep(who, input.step, result)
      }
      await release()
      if (readable && replies.length > 1) await keep(who, inputs[replies.length - 1]!.step, replies.at(-1)!)
      if (replies.some(reply => reply.outcome !== 'done')) timing = undefined
      return { results: replies, timing }
    } finally {
      await late.arrive()
    }
  }

  return {
    client, step, late,
    async look({ as, tab, picture: requested }: LookParams): Promise<LookResult> {
      const who = await client(as)
      const view = await who.look(tab, undefined, true)
      const kept = requested || failed(view) ? [await picture(who, tab, 'look')] : undefined
      return { ...pageState(view), text: view.text, kept, scan: await accessibility(who, { as, tab }, view.path) }
    },
    async read({ reading, id, expectation, check }: ReadParams): Promise<Reading> {
      if (!check && attempt.purpose !== 'look') throw new Error('A replay needs a check')
      const who = await client(reading.as)
      const { selection, view, place, record, blockedBy, kept } = await observe(who, reading, true)
      return {
        id, attempt, build, expectation, check, person: reading.as, place, record, field: fields(reading),
        ...selection, blockedBy, after: view && pageState(view),
        kept: view ? [...kept ?? [], await picture(who, reading.tab, 'reading')] : kept,
        // A completed download can change the page. A blocked link leaves no comparable click.
        scan: view && await accessibility(who, reading, view.path, 'file' in reading && kept ? 'download' : 'page'),
      }
    },
    async close() {
      await Promise.allSettled(people.values().map(async who => (await who).close()))
    },
  }
}
