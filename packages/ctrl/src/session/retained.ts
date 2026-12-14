import type { CtrlObservation } from './status.js'

export const KEPT_AFTER_RELEASE = 1

export function createRetainedObservations() {
  const observations = new Map<string, CtrlObservation>()
  return {
    add(observation: CtrlObservation) {
      observations.set(observation.id, observation)
    },
    get: (id: string) => observations.get(id),
    latest() {
      let last: CtrlObservation | undefined
      for (const observation of observations.values()) last = observation
      return last
    },
    release() {
      for (const id of observations.keys()) {
        if (observations.size <= KEPT_AFTER_RELEASE) break
        observations.delete(id)
      }
    },
    forget: () => observations.clear(),
  }
}
