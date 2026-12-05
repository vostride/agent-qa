// Owns the lifecycle but no verdict logic or I/O; one code path runs the terminal sequence.

import type {
  MaskFn,
  MemberTestOutcome,
  PerTestOutcome,
  PostProcessingDisposition,
  RecordingRef,
  RunCompletion,
  RunSession,
  RunStatus,
  TestRetryScheduledPayload,
} from '@vostride/agent-qa-schema'
import {
  CURRENT_BUS_SCHEMA_VERSION,
  projectTestFinished,
  quarantineAppliesToTest,
} from '@vostride/agent-qa-schema'
import { createRunEventBus } from './bus.js'
import { createLiveStreamHub } from './live-stream-hub.js'
import { deriveAggregateVerdict, deriveMemberOutcome } from './verdict.js'
import { mayStartAnotherAttempt } from './retry-rule.js'
import { classifyRootCause } from './root-cause.js'
import { createMemberEventSink, guardEmit } from './event-sink.js'
import { assembleHandoff, assemblePerTestOutcome, skippedPerTestOutcome } from './handoff-assembly.js'
import type {
  MemberEventSink,
  MemberEvidenceContext,
  PostVerdictOutcome,
  RunConfig,
  RunTimerPort,
} from './ports.js'
import { POST_VERDICT_STEP_BUDGET_MS } from './ports.js'
import type { RunMemberDescriptor } from './ports.js'
import type { EarlierAttempt, TestResult } from '../result.js'
import { redactSecretValue } from '@vostride/agent-qa-ctrl'

// Re-export the port contracts that `run-shell.test.ts` imports through `../shell.js`.
export type {
  RunConfig,
  RunMemberDescriptor,
  MemberTestExecutor,
  MemberTestRunContext,
} from './ports.js'

// A sentinel, so the `catch` stays reserved for a step that actually threw.
const POST_VERDICT_TIMED_OUT: unique symbol = Symbol('post-verdict-budget-expired')

/**
 * Race a promise against a bounded one-shot, on the run's OWN clock when it has one.
 *
 * `ports.timer` is the post-verdict bound's clock, kept apart from the bus heartbeat, so a unit pin
 * that fires the fake timer drives this bound deterministically; without one, a real unref'd
 * `setTimeout` bounds it exactly as the bus's default clock does. The timer is ALWAYS cancelled —
 * a bound that outlived the race it bounded would keep the process alive past a run that had
 * already finished.
 *
 * The loser is not cancelled, and cannot be: a promise the host handed over has no abort seam. A
 * step that answers after the budget answers into a void, which is what "detached" already means.
 */
async function raceWithBudget(
  work: Promise<PostVerdictOutcome>,
  budgetMs: number,
  timer: RunTimerPort | undefined,
): Promise<PostVerdictOutcome | typeof POST_VERDICT_TIMED_OUT> {
  let cancel: (() => void) | undefined
  const expiry = new Promise<typeof POST_VERDICT_TIMED_OUT>(resolve => {
    if (timer !== undefined) {
      cancel = timer.schedule(budgetMs, () => resolve(POST_VERDICT_TIMED_OUT))
      return
    }
    const handle = setTimeout(() => resolve(POST_VERDICT_TIMED_OUT), budgetMs) as unknown as {
      unref?: () => void
    }
    handle.unref?.()
    cancel = () => clearTimeout(handle as unknown as ReturnType<typeof setTimeout>)
  })
  try {
    return await Promise.race([work, expiry])
  } finally {
    cancel?.()
  }
}

// Uses schema's `quarantineAppliesToTest`, so the CLI reporters reach the same answer.
function isMemberQuarantined(
  member: RunMemberDescriptor,
  quarantined: RunConfig['quarantined'],
): boolean {
  return quarantineAppliesToTest(quarantined, {
    filePath: member.filePath,
    testName: member.name,
  })
}

// One expression for the roster and the stamps, so announced handles match event handles.
function memberHandleIndex(member: RunMemberDescriptor, index: number): number {
  return member.testIndex ?? index
}

// What a unit reads of one member's run to decide whether the unit runs again.
interface SettledMember {
  result?: TestResult
  outcome: MemberTestOutcome
  quarantined: boolean
}

// A member that did not run in the ended attempt has no result, so its retry event says skipped.
function endedAttempt({ result, outcome }: SettledMember): TestRetryScheduledPayload['previous'] {
  if (result === undefined) return { outcome }
  return {
    outcome,
    durationMs: result.duration,
    ...(result.recording !== undefined ? { recording: result.recording } : {}),
    ...(result.infrastructure !== undefined ? { infrastructure: result.infrastructure } : {}),
  }
}

// Detached, so a later attempt cannot change what an ended one kept; a skipped member has no result.
function keptAttempt(attempt: number, { result, outcome }: SettledMember): EarlierAttempt {
  if (result === undefined) return { attempt, outcome }
  const { earlierAttempts: _earlier, firstFailedAttempt: _first, ...ended } = result
  return { attempt, outcome, result: structuredClone(ended) }
}

// A member's failed runs in its unit; it outlives a skip, so a skipped member keeps its hint.
interface MemberFailureRecord {
  first?: NonNullable<TestResult['firstFailedAttempt']>
  latestSummary?: string
}

function recordFailure(
  failures: Map<number, MemberFailureRecord>,
  i: number,
  attempt: number,
  { result, outcome }: SettledMember,
): void {
  if (result === undefined || (outcome !== 'failed' && outcome !== 'timeout')) return
  let first = failures.get(i)?.first
  if (first === undefined && result.status === 'failed') {
    // Detached as the member runner keeps a single test's, before another attempt can mutate it.
    const { firstFailedAttempt: _nested, ...original } = result
    first = { attempt, result: structuredClone(original) }
  }
  const latestSummary = result.failureSummary || undefined
  failures.set(i, {
    ...(first !== undefined ? { first } : {}),
    ...(latestSummary !== undefined ? { latestSummary } : {}),
  })
}

// Consecutive members sharing a fail-fast group and a lane run, and run again, as one unit.
interface MemberUnit {
  indices: readonly number[]
  group?: string
  lane?: string
}

function groupIntoUnits(members: readonly RunMemberDescriptor[]): MemberUnit[] {
  const units: { indices: number[]; group?: string; lane?: string }[] = []
  members.forEach((member, i) => {
    const last = units.at(-1)
    if (
      last !== undefined &&
      member.failFastGroup !== undefined &&
      member.exclusiveLane !== undefined &&
      last.group === member.failFastGroup &&
      last.lane === member.exclusiveLane
    ) {
      last.indices.push(i)
      return
    }
    units.push({
      indices: [i],
      ...(member.failFastGroup !== undefined ? { group: member.failFastGroup } : {}),
      ...(member.exclusiveLane !== undefined ? { lane: member.exclusiveLane } : {}),
    })
  })
  return units
}

// A count that is not a whole number of 0 or more reads as 0, so no host can loop a group forever.
function retryCountFrom(count: number): number {
  return Number.isSafeInteger(count) && count >= 0 ? count : 0
}

/**
 * Start a run. Constructs the session SYNCHRONOUSLY — the bus, `runStarted` at seq 1, the
 * run-level AbortController — then kicks the async member pool whose settled result feeds `done`.
 * Returns the addressable {@link RunSession} immediately.
 *
 * Members execute through a BOUNDED CONCURRENT POOL, and the terminal sequence is ONE code path,
 * run once, after the pool settles. Concurrency changes which member is in flight when; it does not
 * change who publishes the verdict, or when `runFinished` is last.
 */
export function startRun(config: RunConfig): RunSession {
  const mask: MaskFn = (text) => redactSecretValue(text, config.secretRedactor)
  const ports = config.ports ?? {}
  const timer = ports.timer

  // The bus heartbeat runs on its own default clock — the injected `ports.timer` is reserved for
  // the post-verdict bound and the frame hub, so that firing it in a test is unambiguous (heartbeat
  // re-arm on every publish would otherwise clobber those bounds on a single shared fake timer).
  const bus = createRunEventBus({ runId: config.runId, eventLog: ports.eventLog })

  // Frames are side-channel data; the hub publishes no bus event of its own.
  const liveStreams = createLiveStreamHub({
    ...(ports.timer === undefined ? {} : { timer: ports.timer }),
    onWarning: (code, message) => {
      bus.publish('runWarning', { code, message })
    },
    // A subscriber's fault never reaches the bus; the host decides where it goes.
    ...(ports.onSubscriberFault === undefined ? {} : { onSubscriberFault: ports.onSubscriberFault }),
  })

  const startedAt = timer?.now() ?? Date.now()

  // The handle roster is a payload field derived through `memberHandleIndex`, not a new event.
  bus.publish('runStarted', {
    busSchemaVersion: CURRENT_BUS_SCHEMA_VERSION,
    scope: config.scope,
    executionContext: config.executionContext,
    buildOrdinal: config.buildOrdinal,
    configDigests: config.configDigests,
    memberTestCount: config.members.length,
    handles: config.members.map(memberHandleIndex),
  })

  // A plugin's progress reaches the bus masked, between runStarted and the verdict, and the relay
  // is detached once, before the verdict or when the run throws.
  let detachRemoteProgress: (() => void) | undefined
  const detachProgress = (): void => {
    const detach = detachRemoteProgress
    detachRemoteProgress = undefined
    guardEmit(bus, () => detach?.())
  }
  guardEmit(bus, () => {
    detachRemoteProgress = ports.remoteProgress?.attach((payload) => {
      guardEmit(bus, () => {
        bus.publish('remoteProgress', {
          remote: payload.remote,
          message: mask(payload.message),
          ...(payload.testIndex === undefined ? {} : { testIndex: payload.testIndex }),
          ...(payload.queued === undefined ? {} : { queued: payload.queued }),
          ...(payload.percent === undefined ? {} : { percent: payload.percent }),
        })
      })
    })
  })

  // Stage the artifact once after runStarted; a store throw warns and never gates the run.
  try {
    ports.runArtifactStore?.stage(config.runArtifact ?? {})
  } catch (error) {
    bus.publish('runWarning', {
      code: 'artifact-stage-failed',
      message: error instanceof Error ? error.message : String(error),
    })
  }

  let status: 'running' | RunStatus = 'running'
  let runCancelled = false
  const runController = new AbortController()

  const done: Promise<RunCompletion> = (async (): Promise<RunCompletion> => {
    const memberCount = config.members.length
    // The aggregate rule reads slots by position, so completion-order appends would misattribute.
    const outcomeSlots: (PerTestOutcome | undefined)[] = new Array<PerTestOutcome | undefined>(
      memberCount,
    )
    const memberOutcomeSlots: (MemberTestOutcome | undefined)[] = new Array<
      MemberTestOutcome | undefined
    >(memberCount)
    const memberQuarantinedSlots: (boolean | undefined)[] = new Array<boolean | undefined>(
      memberCount,
    )
    // Every ended attempt of a member whose unit ran again, held also for a member never run again.
    const earlierAttemptSlots: (EarlierAttempt[] | undefined)[] = new Array<
      EarlierAttempt[] | undefined
    >(memberCount)
    const poisonedGroups = new Set<string>()
    // The hash of each member's kept recording; equal bytes share one stored file.
    const keptRecordings = new Map<number, string>()

    // Fail-fast poisoning stops new members from starting; members already in flight finish.
    const runMember = async (
      i: number,
      attempt: number,
      failure?: MemberFailureRecord,
    ): Promise<SettledMember> => {
      const member = config.members[i]
      const testIndex = memberHandleIndex(member, i)
      const name = member.name
      const quarantined = isMemberQuarantined(member, config.quarantined)
      const quarantineMarker = quarantined ? (true as const) : undefined

      // A skipped member has no testStarted, so its testFinished names it and places it in its suite.
      const publishSkipped = (): SettledMember => {
        const skip = skippedPerTestOutcome(
          member,
          testIndex,
          quarantineMarker,
          earlierAttemptSlots[i],
        )
        outcomeSlots[i] = skip
        memberOutcomeSlots[i] = 'skipped'
        memberQuarantinedSlots[i] = quarantined
        bus.publish('testFinished', projectTestFinished(skip, mask, {
          attempt,
          recording: { state: 'absent', reason: 'not-captured' },
          name: member.name,
          filePath: member.filePath,
          suiteId: member.suiteId,
          suiteName: member.suiteName,
          suiteIndex: member.suiteIndex,
          suiteTotal: member.suiteTotal,
        }))
        return { outcome: 'skipped', quarantined }
      }

      // Run cancelled: skip the rest without the executor, published like the fail-fast skip.
      if (runController.signal.aborted) return publishSkipped()

      // A poisoned same-group predecessor skips this member; the executor is never invoked.
      if (member.failFastGroup !== undefined && poisonedGroups.has(member.failFastGroup)) {
        return publishSkipped()
      }

      // Descriptor fields are structural identity and unmasked; `stepTexts` is authored, so masked.
      bus.publish('testStarted', {
        testId: member.testId,
        testIndex,
        attempt,
        name,
        ...(member.filePath !== undefined ? { filePath: member.filePath } : {}),
        ...(member.suiteId !== undefined ? { suiteId: member.suiteId } : {}),
        ...(member.suiteName !== undefined ? { suiteName: member.suiteName } : {}),
        ...(member.suiteIndex !== undefined ? { suiteIndex: member.suiteIndex } : {}),
        ...(member.suiteTotal !== undefined ? { suiteTotal: member.suiteTotal } : {}),
        ...(member.totalSteps !== undefined ? { totalSteps: member.totalSteps } : {}),
        ...(member.stepTexts !== undefined ? { stepTexts: member.stepTexts.map(mask) } : {}),
      })

      // Member abort chained to the run controller so a run-level cancel aborts the active test.
      const memberController = new AbortController()
      const onRunAbort = (): void => memberController.abort()
      if (runController.signal.aborted) memberController.abort()
      else runController.signal.addEventListener('abort', onRunAbort, { once: true })

      // A test's own retry events move the attempt its later events and its testFinished carry.
      const sink = createMemberEventSink({ bus, mask, testIndex, attempt })
      let memberAttempt = attempt
      const events: MemberEventSink = {
        ...sink,
        testRetryScheduled(input) {
          memberAttempt = input.attempt
          sink.testRetryScheduled(input)
        },
      }
      let evidenceContext: MemberEvidenceContext | undefined

      // Race the executor against member abort, or an executor ignoring its signal hangs `done`.
      type RaceOutcome =
        | { kind: 'result'; result: TestResult }
        | { kind: 'error'; error: unknown }
        | { kind: 'aborted' }

      // The member's own clock keeps its run time in a result; an abort-skipped member keeps 0.
      const memberStartedAt = performance.now()
      const executorRaced: Promise<RaceOutcome> = config
        .executor(member, {
          runId: config.runId,
          abortSignal: memberController.signal,
          testIndex,
          events,
          setEvidenceContext(context) {
            evidenceContext = context
          },
          evidenceArtifacts: ports.evidenceArtifacts,
          registerLiveStream(capability, fallback) {
            liveStreams.register(testIndex, capability, fallback)
          },
          warn(code, message) {
            guardEmit(bus, () => {
              bus.publish('runWarning', { code, message: mask(message) })
            })
          },
          ...(failure !== undefined
            ? {
                rerun: {
                  attempt,
                  ...(failure.latestSummary !== undefined
                    ? { previousFailureSummary: failure.latestSummary }
                    : {}),
                },
              }
            : {}),
        })
        .then(
          (r): RaceOutcome => ({ kind: 'result', result: r }),
          (error): RaceOutcome => ({ kind: 'error', error }),
        )

      let onMemberAbort: (() => void) | undefined
      const abortRaced: Promise<RaceOutcome> = memberController.signal.aborted
        ? Promise.resolve<RaceOutcome>({ kind: 'aborted' })
        : new Promise<RaceOutcome>((resolve) => {
            onMemberAbort = (): void => resolve({ kind: 'aborted' })
            memberController.signal.addEventListener('abort', onMemberAbort, { once: true })
          })

      let raced: RaceOutcome
      try {
        raced = await Promise.race([executorRaced, abortRaced])
      } finally {
        runController.signal.removeEventListener('abort', onRunAbort)
        if (onMemberAbort) memberController.signal.removeEventListener('abort', onMemberAbort)
      }

      let result: TestResult
      if (raced.kind === 'result') {
        result = raced.result
      } else if (raced.kind === 'error') {
        // An executor throw becomes a runWarning plus a synthesized failed result, never a crash,
        // and no attempt follows it.
        bus.publish('runWarning', {
          code: 'member-executor-error',
          message: raced.error instanceof Error ? raced.error.message : String(raced.error),
        })
        result = {
          name: member.testId,
          filePath: `${member.testId}.test.ts`,
          status: 'failed',
          steps: [],
          duration: performance.now() - memberStartedAt,
          noRetry: true,
        }
      } else {
        // Abort won the race — the member did not settle after a run-level cancel. Finalize it
        // as `cancelled` through the SAME deriveMemberOutcome/assemblePerTestOutcome helpers below so
        // the "exactly one handoff / verdict once / runFinished last" invariants stay intact. A
        // run-level cancel wins the aggregate outright (deriveAggregateVerdict returns `cancelled`),
        // so this member's own 'cancelled' outcome never changes the aggregate.
        result = {
          name,
          filePath: `${member.testId}.test.ts`,
          status: 'cancelled',
          steps: [],
          duration: performance.now() - memberStartedAt,
        }
      }

      // Only a member that failed earlier in its unit is a re-run, so only it can be classed flaky.
      if (failure !== undefined) {
        result = {
          ...result,
          retryCount: attempt,
          ...(result.firstFailedAttempt === undefined && failure.first !== undefined
            ? { firstFailedAttempt: failure.first }
            : {}),
        }
      }
      const earlier = earlierAttemptSlots[i]
      if (earlier !== undefined && earlier.length > 0) {
        result = { ...result, earlierAttempts: [...earlier] }
      }

      // Every arm converges here, so the handle withdraws its declaration once the race settles.
      liveStreams.register(testIndex, undefined)

      const outcome = deriveMemberOutcome(result)
      // A quarantined failure must not poison its group, or skipped siblings hide real failures.
      if (
        (outcome === 'failed' || outcome === 'timeout') &&
        member.failFastGroup !== undefined &&
        !quarantined &&
        result.remoteRefusal !== true
      ) {
        poisonedGroups.add(member.failFastGroup)
      }

      // Classify here, where `result`, `outcome` and `testIndex` meet, with the member's baseline.
      const rootCause = classifyRootCause({
        result,
        outcome,
        testIndex,
        ...(member.baselineProbe === undefined ? {} : { baselineProbe: member.baselineProbe }),
        mask,
      })

      // Classify the original evidence with this member's baseline; the final retry keeps its own.
      const firstFailure = result.firstFailedAttempt
      const originalOutcome = firstFailure === undefined
        ? undefined
        : deriveMemberOutcome(firstFailure.result)
      const origin = firstFailure !== undefined &&
        (originalOutcome === 'failed' || originalOutcome === 'timeout')
        ? {
            runId: config.runId,
            outcome: originalOutcome,
            rootCause: classifyRootCause({
              result: firstFailure.result,
              outcome: originalOutcome,
              testIndex,
              ...(member.baselineProbe === undefined ? {} : { baselineProbe: member.baselineProbe }),
              mask,
            }),
          }
        : undefined

      const perTest = assemblePerTestOutcome(
        member,
        result,
        outcome,
        {
          testIndex,
          scope: config.scope,
          buildOrdinal: config.buildOrdinal,
          mask,
          ...evidenceContext,
          ...(quarantineMarker !== undefined ? { quarantined: quarantineMarker } : {}),
        },
        rootCause,
        origin,
      )
      outcomeSlots[i] = perTest
      memberOutcomeSlots[i] = outcome
      memberQuarantinedSlots[i] = quarantined
      if (result.recording?.state === 'present') keptRecordings.set(i, result.recording.ref.sha)
      else keptRecordings.delete(i)
      // Enrich testFinished from the TestResult; the projection masks failureSummary.
      bus.publish(
        'testFinished',
        projectTestFinished(perTest, mask, {
          attempt: memberAttempt,
          durationMs: result.duration,
          attemptDurationMs: result.lastAttemptDuration,
          failureSummary: result.failureSummary,
          retryCount: result.retryCount,
          ...(result.recording !== undefined ? { recording: result.recording } : {}),
          ...(result.infrastructure !== undefined ? { infrastructure: result.infrastructure } : {}),
        }),
      )
      return { result, outcome, quarantined }
    }

    // An abandoned attempt's saved videos go, except a file another kept member still names.
    const removeAbandonedRecordings = (
      indices: readonly number[],
      settled: readonly SettledMember[],
    ): void => {
      const abandoned = new Map<string, RecordingRef>()
      for (const { result } of settled) {
        if (result?.recording?.state === 'present') {
          abandoned.set(result.recording.ref.sha, result.recording.ref)
        }
      }
      for (const i of indices) keptRecordings.delete(i)
      const named = new Set(keptRecordings.values())
      for (const [sha, ref] of abandoned) {
        if (named.has(sha)) continue
        try {
          ports.evidenceArtifacts?.removeRecording?.(ref)
        } catch (error) {
          bus.publish('runWarning', {
            code: 'recording-remove-failed',
            message: mask(error instanceof Error ? error.message : String(error)),
          })
        }
      }
    }

    // Runs the unit's members in index order, and runs them all again while the rule allows it.
    // Each run of a member overwrites its own slots, so the slots keep the last attempt's values;
    // the attempts before it are kept in its earlier-attempt slot.
    const runUnit = async (unit: MemberUnit): Promise<void> => {
      const group = unit.group
      const groupAttempts = config.groupAttempts
      const maxRetries =
        group === undefined || groupAttempts === undefined
          ? 0
          : retryCountFrom(groupAttempts.retriesFor(group))
      const failures = new Map<number, MemberFailureRecord>()
      for (let attempt = 0; ; attempt += 1) {
        const settled: SettledMember[] = []
        for (const i of unit.indices) {
          const member = await runMember(i, attempt, failures.get(i))
          settled.push(member)
          if (maxRetries > 0) recordFailure(failures, i, attempt, member)
        }
        if (group === undefined || groupAttempts === undefined) return
        if (
          !mayStartAnotherAttempt({
            attempt,
            maxRetries,
            cancelled: runController.signal.aborted,
            members: settled,
          })
        ) {
          return
        }
        const next = attempt + 1
        try {
          await groupAttempts.restart(group)
        } catch (error) {
          bus.publish('runWarning', {
            code: 'group-restart-failed',
            message: mask(error instanceof Error ? error.message : String(error)),
          })
          return
        }
        // A cancel that landed while the restart ran ends the unit before any retry is announced.
        if (runController.signal.aborted) return
        poisonedGroups.delete(group)
        removeAbandonedRecordings(unit.indices, settled)
        for (const [n, i] of unit.indices.entries()) {
          const ended = settled[n]
          if (ended !== undefined) (earlierAttemptSlots[i] ??= []).push(keptAttempt(attempt, ended))
        }
        const failedAt = settled.findIndex(
          ({ outcome, quarantined }) =>
            (outcome === 'failed' || outcome === 'timeout') && !quarantined,
        )
        const failedIndex = unit.indices[failedAt]
        const failedMember = failedIndex === undefined ? undefined : config.members[failedIndex]
        const failure = settled[failedAt]?.result?.failureSummary
        for (const [n, i] of unit.indices.entries()) {
          const member = config.members[i]
          const testIndex = memberHandleIndex(member, i)
          const ended = settled[n]
          // The member's sink masks the reason, the failed member's name and the ended attempt.
          createMemberEventSink({ bus, mask, testIndex }).testRetryScheduled({
            testId: member.testId,
            testIndex,
            attempt: next,
            maxAttempts: maxRetries + 1,
            ...(failure !== undefined ? { reason: failure } : {}),
            ...(failedMember !== undefined && failedIndex !== undefined
              ? {
                  failedTestIndex: memberHandleIndex(failedMember, failedIndex),
                  failedTestName: failedMember.name,
                }
              : {}),
            ...(ended !== undefined ? { previous: endedAttempt(ended) } : {}),
          })
        }
      }
    }

    // Members sharing an `exclusiveLane` share one resource, so they never interleave.
    const requestedWorkers = Math.floor(config.workers ?? 1)
    const workerCount = Math.max(
      1,
      Math.min(memberCount, Number.isFinite(requestedWorkers) ? requestedWorkers : 1),
    )

    // One FIFO tail per lane. A lane unit chains onto its lane's tail, so lane units execute in the
    // order they were claimed — which is index order, because units are claimed in order.
    const laneTails = new Map<string, Promise<void>>()
    const runInLane = async (lane: string, unit: MemberUnit): Promise<void> => {
      const previous = laneTails.get(lane) ?? Promise.resolve()
      const settled: Promise<void> = previous.then(
        () => runUnit(unit),
        () => runUnit(unit),
      )
      // The stored tail swallows rejection so one unit's throw cannot wedge its lane; the
      // returned promise does NOT, so a throw still propagates exactly as it did from the loop.
      laneTails.set(
        lane,
        settled.then(
          () => undefined,
          () => undefined,
        ),
      )
      await settled
    }

    // Each worker claims the next unit in order; a member that shares no group and lane with its
    // neighbour is a unit of its own.
    const units = groupIntoUnits(config.members)
    let nextUnit = 0
    const worker = async (): Promise<void> => {
      for (;;) {
        const unit = units[nextUnit]
        nextUnit += 1
        if (unit === undefined) return
        if (unit.lane === undefined) await runUnit(unit)
        else await runInLane(unit.lane, unit)
      }
    }

    if (memberCount > 0) {
      await Promise.all(Array.from({ length: workerCount }, () => worker()))
    }

    // A hole warns and is dropped from every slot array together, keeping positions aligned.
    const outcomes: PerTestOutcome[] = []
    const memberOutcomes: MemberTestOutcome[] = []
    const memberQuarantined: boolean[] = []
    for (let i = 0; i < memberCount; i += 1) {
      const perTest = outcomeSlots[i]
      const outcome = memberOutcomeSlots[i]
      const quarantined = memberQuarantinedSlots[i]
      if (perTest === undefined || outcome === undefined || quarantined === undefined) {
        bus.publish('runWarning', {
          code: 'member-outcome-missing',
          message: `Member ${i} produced no outcome slot; it is omitted from the aggregate.`,
        })
        continue
      }
      outcomes.push(perTest)
      memberOutcomes.push(outcome)
      memberQuarantined.push(quarantined)
    }
    // ---- Terminal sequence: one owner ----
    const verdict = deriveAggregateVerdict({
      runCancelled,
      outcomes: memberOutcomes,
      quarantined: memberQuarantined,
    })

    detachProgress()
    // `verdict` exactly once, before any post-processing event.
    bus.publish('verdict', { verdict })
    status = verdict

    const endedAt = timer?.now() ?? Date.now()
    const handoff = assembleHandoff(config, outcomes, verdict, { startedAt, endedAt })

    // Persist the one handoff; a store failure warns and never gates `done`.
    try {
      await ports.handoffStore?.save(handoff)
    } catch (error) {
      bus.publish('runWarning', {
        code: 'handoff-write-failed',
        message: error instanceof Error ? error.message : String(error),
      })
    }

    // Finalize the run artifact before runFinished; a store throw warns and never gates `done`.
    try {
      ports.runArtifactStore?.finalize({ finalizedAt: new Date(endedAt).toISOString() })
    } catch (error) {
      bus.publish('runWarning', {
        code: 'artifact-finalize-failed',
        message: error instanceof Error ? error.message : String(error),
      })
    }

    // Degrade, never gate: every undecided outcome reads `detached`, and runFinished stays last.
    let disposition: PostProcessingDisposition = 'detached'
    if (ports.postVerdict !== undefined) {
      const step = ports.postVerdict
      try {
        const outcome = await raceWithBudget(
          step.run({
            runId: config.runId,
            verdict,
            ...(config.gateRun === true ? { gateRun: true as const } : {}),
            ...(config.excludedFromOutcomes === true
              ? { excludedFromOutcomes: true as const }
              : {}),
          }),
          POST_VERDICT_STEP_BUDGET_MS,
          timer,
        )
        if (outcome === POST_VERDICT_TIMED_OUT) {
          bus.publish('runWarning', {
            code: 'post-verdict-step-timeout',
            message:
              `The post-verdict step did not answer within ${String(POST_VERDICT_STEP_BUDGET_MS)}ms; `
              + 'the run is reported detached and nothing will be drained from this process.',
          })
        } else {
          disposition = outcome.disposition
          if (outcome.warning !== undefined) {
            bus.publish('runWarning', {
              code: outcome.warning.code,
              message: outcome.warning.message,
            })
          }
        }
      } catch (error) {
        bus.publish('runWarning', {
          code: 'post-verdict-step-failed',
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }

    // runFinished LAST, once, carrying the decided disposition, finalSeq = its own seq (the next
    // seq the bus will stamp).
    bus.publish('runFinished', {
      aggregateVerdict: verdict,
      disposition,
      finalSeq: bus.currentSeq + 1,
    })

    // Every started screencast stops before the bus closes — the hub's warnings still have a bus.
    await liveStreams.close()
    bus.close()

    return { verdict, handoff }
  })().finally(detachProgress)

  return {
    id: config.runId,
    get status() {
      return status
    },
    executionContext: config.executionContext,
    subscribe: (fromSeq, handler) => bus.subscribe(fromSeq, handler),
    subscribeFrames: (handle, onFrame, onEnd) => liveStreams.subscribe(handle, onFrame, onEnd),
    streamCapabilityOf: (handle) => liveStreams.capabilityOf(handle),
    cancel(): void {
      // Run-level cancel: abort the active member, skip the rest, aggregate `cancelled`.
      runCancelled = true
      runController.abort()
    },
    done,
  }
}
