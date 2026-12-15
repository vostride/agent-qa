import type { Action } from '@vostride/agent-qa-schema'

import type { OperationCaptureSupport, PlatformAdapter } from '../adapter/platform.js'
import {
  boundedTree,
  type CtrlBoundedTreeRequest,
  type CtrlBoundedTreeResult,
} from '../reads/bounded-tree.js'
import { loadedOf } from '../reads/coverage.js'
import { find, type CtrlFindQuery, type CtrlFindResult } from '../reads/find.js'
import { read, type CtrlReadRequest, type CtrlReadResult } from '../reads/read.js'
import { redactSecretValue, type SecretRedactorPort } from '../secrets.js'
import { dispatch } from './dispatch.js'
import { observe, type IssueObservation } from './observe.js'
import { createRetainedObservations } from './retained.js'
import { takeShot, type CtrlShotRequest, type CtrlShotResult } from './shot.js'
import { reportRefMiss } from './stale-binding.js'
import type {
  CtrlDispatchContext,
  CtrlDispatchResult,
  CtrlObservation,
  CtrlObserveOptions,
  CtrlStaleBindingResult,
} from './status.js'
import { isUnchanged } from './unchanged.js'

export interface CtrlSession {
  dispatch(action: Action, context: CtrlDispatchContext): Promise<CtrlDispatchResult>
  // Answers a ref miss its caller reports, read from an adapter's error text or found by the
  // caller itself; `miss.ref` names the ref that missed. Observes afresh, proposes on the screen
  // handed in, and sends nothing.
  reportRefMiss(
    action: Action,
    miss: { error: string; ref?: string },
    context: CtrlDispatchContext,
  ): Promise<CtrlStaleBindingResult>
  observe(options?: CtrlObserveOptions): Promise<CtrlObservation>
  retained(observationId: string): CtrlObservation | undefined
  boundedTree(request: CtrlBoundedTreeRequest): CtrlBoundedTreeResult
  read(request: CtrlReadRequest): CtrlReadResult
  find(query: CtrlFindQuery): CtrlFindResult
  releaseObservations(): void
  forgetObservations(): void
  screenshot(request: CtrlShotRequest): Promise<CtrlShotResult>
  readDownloadBytes(sha256: string): Uint8Array | undefined
  readonly operationCaptureSupport: OperationCaptureSupport | undefined
}

// The adapter's methods are read off it at each call, never bound here, so a method replaced
// on the adapter after the session was built is the one that runs.
// The session keeps every observation it returns until release, then only the latest.
// A fresh attempt forgets them all and takes the next id from the same counter.
export function createCtrlSession(adapter: PlatformAdapter): CtrlSession {
  let observations = 0
  const retained = createRetainedObservations()
  // Reports and refusals can echo caller input. Keep the redactor off the observation and
  // remember the last one supplied for unknown ids, even after forgetting observations.
  const reportRedactors = new WeakMap<CtrlObservation, SecretRedactorPort>()
  let lastRedactor: SecretRedactorPort | undefined

  function notRetained(request: { observationId: string; secretRedactor?: SecretRedactorPort }) {
    const id = redactSecretValue(request.observationId, request.secretRedactor ?? lastRedactor)
    return {
      kind: 'refused',
      reason: 'observation-not-retained',
      sentence:
        `Observation ${id} is not retained by this session: observe again and name the new one. ` +
        'Nothing was read.',
    } as const
  }

  function issueFor(redactor?: SecretRedactorPort): IssueObservation {
    if (redactor) lastRedactor = redactor
    return (observation) => {
      const previous = retained.latest()
      const unchanged = previous !== undefined && isUnchanged(previous, observation)
      const { viewportWidth, viewportHeight } = observation.state.metadata
      const { loaded, notLoaded } = loadedOf(observation)
      const issued: CtrlObservation = {
        id: `o${++observations}`,
        ...observation,
        capturedAt: observation.state.timestamp,
        refMode: adapter.platform === 'web' ? 'stable' : 'per-observation',
        viewport: { width: viewportWidth, height: viewportHeight },
        loaded,
        ...(loaded === 'partly-loaded' ? { notLoaded } : {}),
        unchanged,
        ...(unchanged ? { sameAs: previous.id } : {}),
      }
      if (redactor) reportRedactors.set(issued, redactor)
      retained.add(issued)
      return issued
    }
  }

  return {
    async dispatch(action, context) {
      const issue = issueFor(context.secretRedactor)
      const verdict = await dispatch(adapter, action, context, issue, retained.latest)
      return { ...verdict, decidedBy: context.decidedBy, verification: 'none' }
    },
    async reportRefMiss(action, miss, context) {
      const issue = issueFor(context.secretRedactor)
      const verdict = await reportRefMiss(adapter, action, miss, context, issue)
      return { ...verdict, decidedBy: context.decidedBy, verification: 'none' }
    },
    async observe(options) {
      return await observe(adapter, options ?? {}, issueFor(options?.secretRedactor))
    },
    retained: retained.get,
    boundedTree(request) {
      const observation = retained.get(request.observationId)
      if (!observation) return notRetained(request)
      return boundedTree(observation, request, observation === retained.latest())
    },
    read(request) {
      const observation = retained.get(request.observationId)
      if (!observation) return notRetained(request)
      const secretRedactor = reportRedactors.get(observation) ?? request.secretRedactor
      return read(observation, { ...request, secretRedactor }, observation === retained.latest())
    },
    find(query) {
      const observation = retained.get(query.observationId)
      if (!observation) return notRetained(query)
      const secretRedactor = reportRedactors.get(observation) ?? query.secretRedactor
      return find(observation, { ...query, secretRedactor }, observation === retained.latest())
    },
    releaseObservations: retained.release,
    forgetObservations: retained.forget,
    async screenshot(request) {
      const observation = retained.get(request.observationId)
      if (!observation) return notRetained(request)
      const secretRedactor = reportRedactors.get(observation) ?? request.secretRedactor
      const latest = observation === retained.latest()
      return takeShot(adapter, observation, { ...request, secretRedactor }, latest)
    },
    readDownloadBytes(sha256) {
      return adapter.readDownloadBytes?.(sha256)
    },
    get operationCaptureSupport() {
      return adapter.operationCaptureSupport
    },
  }
}

declare const boundBrand: unique symbol

// An adapter with the one session built over it, so whatever acts through the session and
// whatever reads the adapter's logs and recording name the same browser. Only `bindAdapter`
// makes one.
export interface CtrlBoundAdapter<A extends PlatformAdapter = PlatformAdapter> {
  readonly adapter: A
  readonly session: CtrlSession
  readonly [boundBrand]: true
}

export function bindAdapter<A extends PlatformAdapter>(adapter: A): CtrlBoundAdapter<A> {
  return Object.freeze({ adapter, session: createCtrlSession(adapter) }) as CtrlBoundAdapter<A>
}
