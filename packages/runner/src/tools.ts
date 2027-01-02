import { coverageProof } from '@vostride/protocol/coverage'
import type { Coverage, SecondLook } from '@vostride/protocol/facts'
import { allowed, type ToolCall, type ToolResult } from '@vostride/protocol/session'
import { redact, redactJson } from './plain.ts'
import { acceptPromises, unavailable, type Sources } from './sources.ts'
import { protectedFailure, submitCase, type AssessCase } from './tools/cases.ts'
import { fromSource, Refusal, requireProof, type Input } from './tools/evidence.ts'
import { inabilityProof, review, validate } from './tools/proof.ts'
import { visits, type VisitOptions } from './tools/visits.ts'

type Options = VisitOptions & { registry: Sources, assessCase: AssessCase }
type Submission = { promises?: string, irrelevant?: boolean, validation?: SecondLook, coverage?: Coverage }

// One handler per child. The channel keeps the calls of a visit in order and rejects duplicate IDs before delivery.
export function handleTool(options: Options) {
  const { job, run, registry, saved } = options
  const original = job.mode === 'challenge' ? saved.recordings.find(r => r.checks.some(c => c.id === job.check)) : undefined
  const visit = visits(options, original?.steps)
  const issued = new Set<string>()
  // Whoever goes on with the work of another session may correct its checks.
  const open = job.mode === 'discover' ? job.remaining?.promises : undefined
  const checks = new Set(open?.flatMap(p => p.checks.map(c => c.id)))
  const submitted: Submission = {}
  const proof = job.mode === 'coverage' ? coverageProof(job) : undefined
  let closed = false

  function expectation(id: string) {
    const entry = saved.expectations.find(e => e.id === id)
    requireProof(issued.has(id) && entry, 'Use a saved ID returned by promises in this session.')
    return entry
  }

  async function promises(input: Input<'promises'>, id: string, signal: AbortSignal) {
    const { entries, exclusions, irrelevant } = input
    requireProof(irrelevant ? !entries.length && exclusions.length && !issued.size : entries.length,
      'List the promises, or give an empty list with irrelevant and explain why in exclusions.')
    const result = await fromSource(() => acceptPromises(registry, {
      entries, exclusions, writtenBy: 'session', observations: visit.pages,
    }, { expectations: saved.expectations, exclusions: saved.exclusions ?? [] }),
    'Nothing from this list was saved. Hand in all of it again with the following corrected, and leave no entry out.\n')
    signal.throwIfAborted()
    for (const [i, entry] of result.expectations.entries()) {
      if (entry !== saved.expectations[i]) await run.add({ kind: 'expectation', expectation: entry })
    }
    saved.expectations = result.expectations
    saved.exclusions = result.exclusions
    for (const value of result.ids.values()) issued.add(value)
    submitted.promises = id
    submitted.irrelevant = !!irrelevant
    return { text: JSON.stringify(Object.fromEntries(result.ids)) }
  }

  async function cannot({ expectation: id, proof, ...reason }: Input<'cannot'>, signal: AbortSignal) {
    const entry = expectation(id)
    requireProof(!saved.cases.some(c => c.expectation === id && protectedFailure(saved, c)),
      'An inability cannot withdraw a failure.')
    const verified = await inabilityProof(visit, entry, registry, proof)
    const item = unavailable(entry, reason)
    signal.throwIfAborted()
    await run.add({ kind: 'gap', gap: { ...reason, expectation: id, untried: [entry.says] }, proof: verified })
    if ('untried' in item) saved.gaps.push(item)
    else (saved.exclusions ??= []).push(item)
    return { text: 'Saved the reason for ' + id + '.' }
  }

  async function dispatch(call: ToolCall, signal: AbortSignal): Promise<ToolResult> {
    const { name, input } = call
    requireProof(!closed && allowed[job.mode].includes(name), 'This job has no such tool.')
    requireProof(!submitted.validation && !submitted.coverage, 'This reader already submitted its answer.')
    switch (name) {
      case 'files': return { text: await fromSource(() => registry.files(input)) }
      case 'source': return { text: await fromSource(() => registry.source(input)) }
      case 'diff': {
        const text = await fromSource(() => registry.diff({ ...input, named: job.mode === 'coverage' }))
        signal.throwIfAborted()
        proof?.received(call, text)
        return { text }
      }
      case 'promises': return promises(input, call.id, signal)
      case 'validate': {
        requireProof(job.mode === 'challenge', 'Only the independent reader can validate a case.')
        // Proof must match the actual inputs, even when the reader saw a masked recording.
        const actual = original ? { ...job, recording: { ...job.recording, steps: original.steps } } : job
        const validation = await validate(actual, options, visit, registry, input)
        await visit.close(signal)
        signal.throwIfAborted()
        await run.add({ kind: 'validation', validation })
        // The proof is complete here, even if the reader never receives this reply.
        ;(saved.validations ??= []).push(validation)
        submitted.validation = validation
        return { text: 'Saved' }
      }
      case 'review': {
        requireProof(job.mode === 'coverage' && proof, 'Only the final reader can review coverage.')
        const coverage = await review(job, saved, registry, input, proof)
        signal.throwIfAborted()
        await run.add({ kind: 'coverage', coverage })
        submitted.coverage = coverage
        return { text: 'Saved' }
      }
    }
    requireProof(job.mode !== 'discover' || issued.size, 'Hand in the promises before trying the app.')
    if (call.name === 'cannot') return cannot(call.input, signal)
    if (call.name === 'expect') {
      const entry = expectation(call.input.recording.expectation)
      return submitCase(options, visit, entry, checks, call.input, signal)
    }
    return visit.call(call, signal)
  }

  async function answer({ signal: caller, ...call }: ToolCall & { signal: AbortSignal }): Promise<ToolResult> {
    const signal = AbortSignal.any([options.signal, caller])
    signal.throwIfAborted()
    try {
      const result = await dispatch(call, signal)
      signal.throwIfAborted()
      if ('text' in result) {
        const clean = ['act', 'expect', 'look', 'promises', 'read'].includes(call.name) ? redactJson : redact
        result.text = clean(result.text, run.asked.recipe.environment)
      }
      return result
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof Refusal) return { refused: redact(error.message, run.asked.recipe.environment) }
      throw error
    }
  }

  async function close(interrupted: boolean) {
    closed = true
    await visit.close(options.signal, interrupted)
  }

  // Call close once the session has finished. Without it an open visit counts as cut off.
  return Object.assign(answer, { submitted, close: () => close(false), [Symbol.asyncDispose]: () => close(true) })
}
