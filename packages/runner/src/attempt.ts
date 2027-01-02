import { addAbortListener } from 'node:events'
import { filledIn } from '@vostride/answers/compare'
import type { Build, Stop } from '@vostride/protocol/base'
import { checksIn, missingSignIn, ofExtension, readingKeys, readingStep, recordingProblem, type Check, type Read, type Recording, type Step, when } from '@vostride/protocol/cases'
import type { Failure, Observation, Order, PlayedStep, Reading, Reason, Scan, Seed, StepResult, Trace } from '@vostride/protocol/facts'
import { listFor } from '@vostride/protocol/measurements'
import { codes, TalkError } from '@vostride/protocol/talk'
import { begin, end, late, look, prepare, read, step, withoutTime, type LookParams, type StepParams, type StepReply, type Trial } from '@vostride/protocol/worker'
import { expectations, readExtension, usedBy, useExtension } from './attempt/extensions.ts'
import { diagnose } from './attempt/failures.ts'
import { matches, needsCommand, noCommands, sequence } from './attempt/sequence.ts'
import { delivered, met, type Timing } from './attempt/timing.ts'
import { answered, clicked } from './attempt/twice.ts'
import { sensitive } from './inputs.ts'
import { openBuild, type ActiveBuild } from './rooms/builds.ts'
import { DockerError } from './rooms/docker.ts'
import { connectPeople } from './rooms/proxy.ts'
import type { startRun } from './store.ts'
import type { Worker } from './worker.ts'

type Options = {
  run: Awaited<ReturnType<typeof startRun>>
  image: string
  seed: Seed | undefined
  worker: Pick<Worker, 'call' | 'pairs'>
  signal: AbortSignal
  optionKeys?: Map<StepResult, string[]>
  competing?: Map<string, Set<string>>
  build: Build
  failing?: string
} & Omit<Trial, 'id'> & (
  { recording: Recording } |
  { purpose: 'look', recording?: undefined, uses?: string[], setup?: Pick<Recording, 'steps' | 'values' | 'people' | 'data'> }
)

class WrongReply extends Error {}

type Input = { step: Step, privateInput?: 'withheld' }
type Reply = { result: StepReply, error?: unknown } | { result?: never, error: unknown }

// A field can show a password from the start. Its name is reason enough to keep the input out of looks and pictures.
function privacy(action: Step, privateInput?: 'withheld'): StepParams['privateInput'] {
  return privateInput ?? (action.do === 'type' && sensitive(action.name) ? 'hidden' : undefined)
}

export async function openAttempt(options: Options) {
  const { run, image, seed, worker, build, purpose, control, failing, recording } = options
  // A second reader starts under the same conditions but supplies every action and reading itself.
  const setup = recording ?? options.setup
  const cancel = new AbortController()
  const signal = AbortSignal.any([options.signal, cancel.signal])
  const { recipe } = run.asked
  const id = 'a' + crypto.randomUUID()
  const attempt: Trial = { id, purpose, control }
  const trace: Trace = {
    ...attempt, build, failing, expectation: recording?.expectation, check: recording?.checks[0]?.id,
    steps: [], readings: [], eligible: false,
  }
  const readings: Reading[] = []
  let originalRecords: Set<string> | undefined
  const measured = new Map<string, Reading>()
  const reported = new Set<string>()
  const resources = new AsyncDisposableStack()
  let app: ActiveBuild
  let connections: Awaited<ReturnType<typeof connectPeople>>
  let plan: ReturnType<typeof sequence>
  let pending = Promise.resolve()
  let closing: Promise<void> | undefined
  const lastStep = () => trace.steps.at(-1)?.number

  function interrupt(reason: Reason, details: string, remedy?: string) {
    trace.eligible = false
    trace.reason = reason
    trace.details = details
    trace.remedy = remedy
  }

  async function failure(item: Failure) {
    if (item.kind === 'exit' && app.services) item.lastLines = app.services.publicLog(item.lastLines)
    if (item.kind !== 'response' || !item.background) {
      interrupt(item.kind === 'network' ? 'needs internet' : 'effect unknown', item.details)
    }
    ;(trace.failures ??= []).push(item)
    await run.add({ kind: 'failure', attempt: id, failure: item })
  }

  function extensionFailure(details: string) {
    return failure({ id: crypto.randomUUID(), kind: 'extension', step: lastStep(), details })
  }

  async function cancelled() {
    if (signal.reason?.name !== 'TimeoutError') return interrupt('stopped', 'The attempt was stopped.')
    // An app without a deadline waits for a silent service until the time is over.
    const issue = await app?.services?.quiet(true, new AbortController().signal)
    if (issue) await extensionFailure(issue)
    else interrupt('out of time', 'Time ran out during the attempt.')
  }

  async function problem(error: unknown, action?: Step | Read) {
    if (signal.aborted) return cancelled()
    if (error instanceof ReferenceError) return interrupt('does not fit', error.message)
    // Docker cuts off the command of an extension when the app exits.
    if (error instanceof DockerError && action && ('read' in action || 'do' in action && ofExtension(action))) {
      if (await inspect({ handlerFailed: true })) return
    }
    // Navigation can throw in a healthy worker when the app exits or stops answering.
    if (error instanceof TalkError && error.code === codes.failed) {
      const place = action && 'path' in action ? action.path : undefined
      if (await inspect({ final: true, uncertain: !!action, place })) return
    }
    const child = error instanceof TalkError || error instanceof WrongReply
    await failure({
      id: crypto.randomUUID(), step: lastStep(), kind: child ? 'worker' : 'host',
      details: error instanceof WrongReply ? error.message : child
        ? 'The browser worker did not complete the call.' : 'Could not run the app or keep its evidence.',
    })
  }

  async function stop(item: Stop) {
    if (app?.services) item.lastLines = app.services.publicLog(item.lastLines)
    // A visit has no saved recording linking a stop on the old build to the requested update.
    if (item.build === build || purpose !== 'look' && recording?.steps.some(s => s.do === 'update')) trace.stop = item
    if (item.cause === 'extension') interrupt('does not start', item.lastLines.join('\n'))
    else interrupt(item.cause === 'network' ? 'needs internet' : 'does not start', 'The ' + item.build + ' build stopped during ' + item.stage + ' (' + item.cause + ').')
    await run.add({ kind: 'stop', stop: item })
  }

  function beginAction(number = lastStep()) {
    const { mark, since } = connections.beginAction()
    app.beginAction(mark, since, number)
  }

  async function inspect(evidence: Parameters<typeof diagnose>[2], tab?: Pick<Read, 'as' | 'tab'>) {
    const issue = await diagnose(app, connections, { step: lastStep(), ...evidence })
    if (issue) {
      await failure(issue)
      return issue
    }
    if (!tab || !evidence.after) return
    // A tab remembers failed requests until the next document, even when read several times.
    for (const resource of evidence.after.notLoaded ?? []) {
      if (resource.kind !== 'response' || resource.status < 500) continue
      const { path, status } = resource
      const place = withoutTime(path)
      const key = JSON.stringify([tab.as, tab.tab ?? 'main', evidence.after.documentNumber, status, place])
      if (reported.has(key)) continue
      reported.add(key)
      await failure({
        id: crypto.randomUUID(), step: lastStep(), kept: evidence.kept, kind: 'response',
        background: { noRoute: connections.missed.has(status + ' ' + path.split('?')[0]) },
        place, status, details: 'The app returned HTTP ' + status + '.',
      })
    }
  }

  async function keep(item: { kept?: string[], scan?: Scan }, as: string, number?: number) {
    const { scan } = item
    if (scan) {
      if (scan.as !== as) throw new WrongReply('The page scan belongs to someone else.')
      scan.id = crypto.randomUUID()
      scan.step = number
    }
    const saved = new Set<string>()
    try {
      for (const name of Iterator.concat(item.kept ?? [], scan?.kept ?? [])) {
        if (saved.has(name)) continue
        await run.keep(id, name)
        saved.add(name)
      }
    } catch (error) {
      // Losing a picture must not erase a completed step or leave a dangling reference.
      if (item.kept) item.kept = item.kept.filter(name => saved.has(name))
      if (scan?.kept) scan.kept = scan.kept.filter(name => saved.has(name))
      throw error
    }
  }

  async function start() {
    await run.add({ kind: 'attempt', attempt, build })
    signal.throwIfAborted()
    if (recording) {
      const issue = recordingProblem(recording, recipe)
      if (issue) return interrupt('does not fit', issue.details, issue.remedy)
      if (needsCommand(recording)) return interrupt('no way to try it', noCommands, 'Use a step of a person or an extension instead.')
    }
    plan = sequence(recipe, setup, control)
    const saved = failing ? run.failing.get(failing) : undefined
    if (build === 'failing' && !saved) return interrupt('does not fit', 'The failing build was not saved.')
    const opened = await openBuild({
      run: { folder: run.folder, shelf: run.shelf, builds: { ...run.builds, failing: saved } },
      uses: recording ? usedBy(recording) : options.uses,
      image, recipe, signal, seed, data: setup?.data, attempt, build: plan.startsBefore ? 'before' : build,
    })
    if ('stop' in opened) return stop(opened.stop)
    app = resources.use(opened)
    const names = [...Object.keys(recipe.people), 'visitor']
    connections = resources.use(await connectPeople({ id: app.id, address: app.address, origins: app.origins, people: names, signal }))
    const people = Object.fromEntries(names.map(as => [as, {
      proxy: connections.proxies[as]!, signIn: recipe.people[as], javaScript: setup?.people?.[as]?.javaScript ?? true,
      origins: app.origins.length ? app.origins : undefined,
    }]))
    const folder = await run.attemptFolder(id)
    resources.defer(async () => {
      // Even a cancelled begin may have opened contexts. The peer belongs to the whole run.
      try {
        await worker.call(end, { attempt: id }, AbortSignal.timeout(5000))
      } catch (error) {
        if (!trace.reason) await problem(error)
      }
    })
    await worker.call(begin, { attempt, build, address: app.address, folder, people }, signal)
  }

  async function finish() {
    signal.removeEventListener('abort', onAbort)
    try {
      await pending
      if (!trace.reason && signal.aborted) await cancelled()
      if (!trace.reason) await inspect({ final: true })
      else if (!signal.aborted && !trace.stop && !trace.failures?.length) {
        // Even a step that could not be played can have triggered a service in the background.
        const issue = await app?.services?.quiet()
        if (issue) await extensionFailure(issue)
      }
    } catch (error) {
      await problem(error)
    } finally {
      const lookups = app?.lookups() ?? []
      if (lookups.length) trace.lookups = lookups
      await resources.disposeAsync()
      for (const lookup of lookups) await run.add({ kind: 'lookup', attempt: id, lookup })
    }
  }
  const close = () => closing ??= finish()
  const onAbort = () => { void close() }

  // Serialize only this attempt. A stopped or cancelled call never hands a later action to the worker.
  async function order<T>(stop: AbortSignal | undefined, work: () => Promise<T>) {
    if (closing || trace.reason) return
    const previous = pending
    const next = Promise.withResolvers<void>()
    pending = next.promise
    try {
      await previous
      if (trace.reason) return
      if (stop?.aborted) cancel.abort(stop.reason)
      signal.throwIfAborted()
      using _ = stop && addAbortListener(stop, () => cancel.abort(stop.reason))
      return await work()
    } catch (error) {
      await problem(error)
    } finally {
      next.resolve()
    }
  }

  async function replace(action: Extract<Step, { do: 'restart' | 'update' }>): Promise<StepResult> {
    await connections.disconnect()
    signal.throwIfAborted()
    const next = await (action.do === 'restart' ? app.restart() : app.update(build))
    if ('stop' in next) {
      await stop(next.stop)
      return { outcome: 'unknown', because: trace.details! }
    }
    // What a tab or a reading makes the app ask for from now on belongs to this step.
    const number = plan.number(lastStep() ?? 0)
    await app.services?.beginStep(number)
    await connections.switchTo(next.id)
    beginAction(number)
    // A tab can keep polling while we deliberately disconnect the app.
    connections.refused.length = 0
    return { outcome: 'done' }
  }

  async function save(input: Step, number: number, result: StepResult, timing?: Timing) {
    const played: PlayedStep = { number, ...(purpose === 'look' && { step: input }), result, ...timing }
    trace.steps.push(played)
    await run.add({ kind: 'step', attempt: id, step: played })
    if (!trace.reason && result.outcome !== 'done' && (recording || result.outcome === 'unknown')) {
      interrupt(result.outcome === 'unknown' ? 'effect unknown' : 'does not fit', result.because)
    }
    return played
  }

  async function lost(input: Step, action: ReturnType<typeof plan.step>, number: number, error: unknown) {
    const played = await save(input, number, { outcome: 'unknown', because: 'The step ended without a confirmed result.' })
    await problem(error, action)
    return played
  }

  async function record(input: Step, action: ReturnType<typeof plan.step>, number: number, reply: Reply, timing?: Timing, partner?: string) {
    const { result } = reply
    if (!result) return lost(input, action, number, reply.error)
    delete result.sent
    delete result.live
    delete result.unproven
    if (result.optionKeys) {
      options.optionKeys?.set(result, result.optionKeys)
      delete result.optionKeys
    }
    if (result.outcome === 'unknown' && result.originalRecords) {
      originalRecords = new Set(result.originalRecords)
      delete result.originalRecords
    }
    try {
      try {
        plan.record(action, result, number)
      } catch {
        throw new WrongReply('The worker did not return the declared creation key.')
      }
      if ('error' in reply) throw reply.error
      if (!partner && 'as' in action) await keep(result, action.as, number)
    } catch (error) {
      if (error instanceof WrongReply) return await lost(input, action, number, error)
      const played = await save(input, number, result, timing)
      await problem(error, action)
      return played
    }
    const played = await save(input, number, result, timing)
    if (partner && signal.aborted) return played
    if (ofExtension(action) && result.outcome === 'unknown') {
      // A request or command of the handler can have ended the app.
      if (!await inspect({ handlerFailed: true })) await extensionFailure(result.because)
    } else if ('as' in action) await inspect({
      as: action.as, partner, method: action.do === 'request' ? action.method : undefined,
      after: result.after, status: result.status, kept: result.kept,
      place: 'path' in action ? action.path : undefined, uncertain: result.outcome === 'unknown', incomplete: result.outcome !== 'done',
    }, action)
    return played
  }

  async function together(actions: ReturnType<typeof plan.step>[], inputs: Input[], release: Order, number: number) {
    const steps = actions.map((step, i) => {
      if (!('as' in step) || ofExtension(step)) throw new ReferenceError('Expected a page action or a request.')
      return { step, privateInput: privacy(step, inputs[i]!.privateInput) }
    })
    const people = steps.map(input => input.step)
    // If one of them can't sign in, neither may act.
    await worker.call(prepare, { attempt: id, people: [people[0]!.as, people[1]!.as] }, signal)
    // Another visit can do something else at the same number.
    const key = JSON.stringify([build, failing, control, number, inputs.map(input => input.step)])
    const targets = options.competing?.getOrInsertComputed(key, () => new Set<string>())
    const { begin, finish, result } = connections.meet(people, release, signal, targets)
    worker.pairs.set(id, begin)
    const results = await Promise.all(steps.map(async (input, i): Promise<Reply> => {
      let result
      try {
        result = await worker.call(step, { attempt: id, ...input, timed: true }, signal)
      } catch (error) {
        return { error }
      } finally {
        // The other person's request may be waiting for one that never comes.
        finish(input.step.as)
      }
      // A stop while the other person waits closes the file store to new evidence.
      try {
        await keep(result, input.step.as, number + i)
        return { result }
      } catch (error) {
        return { result, error }
      }
    }))
    worker.pairs.delete(id)
    if (results.every(reply => !reply.result)) signal.throwIfAborted()
    const replies = results.flatMap(({ result }) => result?.outcome === 'done' ? [result] : [])
    if (replies.length === 2) return { results, timing: met(await result, people, replies, targets) }
    // An action that ended by itself can leave a request without an answer, so take only what is known already.
    const outcome = await Promise.race([result, undefined])
    return { results, unmet: outcome && 'details' in outcome ? outcome : undefined }
  }

  // The worker makes both clicks in one go and tells about each. Only the second one can name a result.
  async function twice(action: ReturnType<typeof plan.step>) {
    if (action.do !== 'click') throw new ReferenceError('Expected a click.')
    const earlier = new Set(connections.exchanges)
    const { begin, finish, result } = connections.meet([action, action], 'forward', signal)
    worker.pairs.set(id, begin)
    let reply: StepReply
    try {
      reply = await worker.call(step, { attempt: id, step: action, timed: true, twice: true }, signal)
    } finally {
      worker.pairs.delete(id)
      finish(action.as)
    }
    const { first, ...last } = reply
    const complete = first && last.outcome === 'done'
    // An action that ended by itself can leave a request without an answer, so take only what is known already.
    const outcome = await (complete ? result : Promise.race([result, undefined]))
    signal.throwIfAborted()
    const since = connections.exchanges.difference(earlier).values().filter(exchange => exchange.as === action.as)
    const later = complete ? answered(last, since) : last
    const results: Reply[] = (first ? [first, later] : [later]).map(result => ({ result }))
    if (complete && later.outcome === 'done') return { results, timing: clicked(outcome!, action, later) }
    return { results, unmet: outcome && 'details' in outcome ? outcome : undefined }
  }

  async function group(inputs: Input[], release: Order = 'forward'): Promise<PlayedStep[] | undefined> {
    const { step: input, privateInput } = inputs[0]!
    const number = plan.number(lastStep() ?? 0)
    let actions: ReturnType<typeof plan.step>[]
    let kind: ReturnType<typeof plan.group>['kind'] | undefined
    if (inputs.length === 1) {
      if (when(input)) throw new ReferenceError('Give the timed action together with the preceding step.')
      try {
        actions = [plan.step(input)]
      } catch (error) {
        const because = error instanceof ReferenceError ? error.message : 'The expanded action does not fit.'
        return [await save(input, number, { outcome: 'not sent', because })]
      }
    } else {
      ({ kind, actions } = plan.group(inputs.map(input => input.step)))
    }
    const first = actions[0]!
    let results: Reply[]
    let timing: Timing | undefined
    let unmet: Timing['missed']
    try {
      // A deliberate restart cuts off requests from the old process. A timed group has a single service interval.
      const issue = await app.services?.beginStep('as' in first ? number : undefined)
      if (issue) {
        const played = await save(input, number, { outcome: 'not sent', because: issue })
        await extensionFailure(issue)
        return [played]
      }
      if ('as' in first) beginAction(number)
      if (kind === 'two people') ({ results, timing, unmet } = await together(actions, inputs, release, number))
      else if (kind === 'double click') ({ results, timing, unmet } = await twice(actions[1]!))
      else if (kind) {
        const steps = actions.map((step, i) => {
          if (!('as' in step) || ofExtension(step) || step.do === 'request' || step.do === 'wait') throw new ReferenceError('Expected a page action.')
          return { step, privateInput: privacy(step, inputs[i]!.privateInput) }
        })
        const reply = await worker.call(late, { attempt: id, inputs: steps }, signal)
        results = reply.results.map(result => ({ result }))
        if (results.length > actions.length) throw new WrongReply('The worker returned too many steps.')
        if (results.length === actions.length && reply.results.every(r => r.outcome === 'done')) timing = delivered(reply)
      } else if (!('as' in first)) results = [{ result: await replace(first) }]
      else if (ofExtension(first)) results = [{ result: await useExtension(app.services, signal, first, { trace, number, add: run.add }) }]
      else results = [{ result: await worker.call(step, { attempt: id, step: first, privateInput: privacy(first, privateInput) }, signal) }]
    } catch (error) {
      return [await lost(input, first, number, error)]
    }
    const played: PlayedStep[] = []
    for (const [i, reply] of results.entries()) {
      // Nobody looks at the page between two quick clicks. What went wrong by then belongs to the second one.
      if (kind === 'double click' && results[i + 1]) {
        played.push(await save(inputs[i]!.step, number + i, reply.result!))
        continue
      }
      const other = actions.at(i - 1)!
      const partner = kind === 'two people' && 'as' in other ? other.as : undefined
      const observed = i === actions.length - 1 && played.every(s => s.result.outcome === 'done') ? timing : undefined
      played.push(await record(inputs[i]!.step, actions[i]!, number + i, reply, observed, partner))
    }
    // A page can give up a save that waits beside its form. Only the proxy knows why it never got an answer.
    // What the app itself did instead, such as asking something, is the better reason.
    const different = played.some(s => s.result.outcome === 'unknown' && s.result.mismatch)
    if (unmet && !different && trace.reason === 'effect unknown' && !trace.failures?.length) interrupt(trace.reason, unmet.details, unmet.remedy)
    return played
  }

  try {
    await start()
  } catch (error) {
    try {
      await problem(error)
    } finally {
      await close()
    }
  }
  if (trace.reason || signal.aborted) await close()
  else signal.addEventListener('abort', onAbort, { once: true })

  return {
    trace, readings, close, [Symbol.asyncDispose]: close,
    get originalRecords() { return originalRecords },
    checkRead(input: Read) {
      try {
        plan.read(input)
      } catch (error) {
        return error instanceof ReferenceError ? error.message : 'The expanded reading does not fit.'
      }
    },
    checkGroup(steps: Step[]) {
      try {
        plan.group(steps)
      } catch (error) {
        return error instanceof ReferenceError ? error.message : 'The expanded actions do not fit.'
      }
    },
    step: (step: Step, stop?: AbortSignal, privateInput?: 'withheld') => order(stop, async () => (await group([{ step, privateInput }]))?.[0]),
    group: (inputs: Input[], stop?: AbortSignal, release?: Order) => order(stop, () => group(inputs, release)),
    look: (input: Omit<LookParams, 'attempt'>, stop?: AbortSignal) => order(stop, async () => {
      const { as, tab } = input
      const remedy = missingSignIn(recipe, as)
      if (remedy) throw new ReferenceError(remedy)
      beginAction()
      const result = await worker.call(look, { ...input, attempt: id }, signal)
      await keep(result, as, lastStep())
      const observation: Observation = { id: crypto.randomUUID(), as, tab, step: lastStep(), result }
      ;(trace.looks ??= []).push(observation)
      await run.add({ kind: 'look', attempt: id, look: observation })
      await inspect({ as, after: result, kept: result.kept }, input)
      return observation
    }),
    read: (input: Read, stop?: AbortSignal, target?: { check: Check, key: string }) => order(stop, async () => {
      const check = target?.check
      const identity = { id: crypto.randomUUID(), expectation: recording?.expectation, check: check?.id }
      const expected = check && plan.expected(check)
      async function save(found: Reading) {
        const reply = check ? listFor(check, found) : found
        readings.push(reply)
        trace.readings.push(reply.id)
        await run.add({ kind: 'reading', reading: reply })
        return reply
      }
      // Two checks of one reading must see the same value, even if the page changes.
      const prior = target && measured.get(target.key)
      if (prior) return save({ ...prior, ...identity, expected, scan: undefined })
      const { reading, step } = plan.read(input)
      const checks = recording && target ? checksIn(recording, control).filter(c => readingKeys(c).includes(target.key))
        .map(c => filledIn(c, plan.expected(c))) : []
      const wanted = expectations(checks, target?.key, measured)
      beginAction()
      let reply: Reading
      try {
        if ('read' in reading) {
          reply = await readExtension(app.services, signal, reading, { ...identity, attempt, build }, wanted)
          if (app.services) {
            await app.arrived(connections.mark())
            reply.log = app.services.publicLog().slice(-10)
          }
        } else {
          const issue = await app.services?.quiet()
          if (issue) {
            await extensionFailure(issue)
            return
          }
          reply = await worker.call(read, { ...identity, reading, attempt: id }, signal)
        }
      } catch (error) {
        await problem(error, reading)
        return
      }
      if (reply.build !== build || !matches(reply, reading, attempt, identity.id, identity.expectation, identity.check)) {
        throw new WrongReply('The worker returned a different reading.')
      }
      // The app can show too little because a service never answered it. In a control the value isn't supposed to fit.
      if (reply.state !== 'not read' && purpose !== 'control' && wanted.holds && !wanted.holds(reply)) {
        const issue = await app.services?.quiet(true)
        if (issue) {
          await extensionFailure(issue)
          return
        }
      }
      reply.step = step ?? lastStep()
      reply.expected = expected
      await keep(reply, reading.as, reply.step)
      await save(reply)
      if (target) measured.set(target.key, reply)
      if ('read' in reading) {
        if (reply.state === 'not read' && !await inspect({ handlerFailed: true })) await extensionFailure(reply.reason)
        return reply
      }
      // An inconclusive search on a visible page concerns this check alone.
      await inspect({
        as: reading.as, after: reply.after, place: reply.place, kept: reply.kept, uncertain: reply.state === 'not read',
        incomplete: reply.state !== 'read' && (!reply.after || reply.after.empty),
      }, reading)
      return reply
    }),
    actions: () => plan.actions(),
  }
}

export async function play(options: Options & { recording: Recording, order?: Order }) {
  await using attempt = await openAttempt(options)
  const { trace, readings } = attempt
  const result = { trace, readings }
  if (trace.reason) return result
  const { recording } = options
  const targets = checksIn(recording, trace.control).flatMap(check => readingKeys(check).map(key => ({ check, key })))
  const checks = Map.groupBy(targets, ({ key }) => readingStep(recording, key, trace.control))
  async function measure(number?: number) {
    for (const target of checks.get(number) ?? []) {
      const reading = await attempt.read(recording.readings[target.key]!, undefined, target)
      if (trace.reason || !reading) return false
    }
    return true
  }
  if (!await measure(0)) return result
  for (const actions of attempt.actions()) {
    const played = await attempt.group(actions.map(step => ({ step })), undefined, options.order)
    if (trace.reason || played?.length !== actions.length || played.some(s => s.result.outcome !== 'done')) return result
    const number = played.at(-1)!.number
    if (checks.has(number) && !await measure(number)) return result
  }
  if (!await measure()) return result
  trace.eligible = trace.purpose !== 'look'
  return result
}
