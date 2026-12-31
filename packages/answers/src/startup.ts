import type { Build, Cause, Probe, Stop } from '@vostride/protocol/base'
import type { Startup } from '@vostride/protocol/facts'

export type { Startup }

type Open = Pick<Extract<Startup, { answer: 'could not check' }>, 'reason' | 'details' | 'remedy'>

const trouble: Partial<Record<Cause, Open>> = {
  dependency: {
    reason: 'does not start',
    details: 'A package that it needs is missing in its folder, or was installed for another system than Linux.',
    remedy: 'install its packages for Linux in its folder, and run this again',
  },
  disk: { reason: 'does not start', details: 'The disk was full.', remedy: 'make room for Docker, and run this again' },
  docker: { reason: 'does not start', details: 'Docker could not run it.', remedy: 'see whether Docker is still open, and run this again' },
  memory: { reason: 'does not start', details: 'It ran out of memory.', remedy: 'let it start with less, and run this again' },
  network: {
    reason: 'needs internet',
    details: 'It could not connect to something that it needs. A build has no internet here.',
    remedy: 'let it start without that, for example with a variable under “environment”, and run this again',
  },
  permission: {
    reason: 'does not start',
    details: 'It was not allowed to do something. Here a build cannot write into its own folder, only into its data folder and /tmp.',
    remedy: 'let it write there, and run this again',
  },
  recipe: {
    reason: 'does not fit',
    details: 'It runs, but it never printed the line that stands under “ready”.',
    remedy: 'name a line that both builds print, and run this again',
  },
  volume: {
    reason: 'does not fit',
    details: 'A volume in the image would change the contents of the build.',
    remedy: 'use an image without that volume, and run this again',
  },
}

function describe({ stage, exitCode, status }: Stop) {
  if (exitCode !== undefined) return `It ended with exit code ${exitCode}.`
  if (status !== undefined) return `Its start page answered with status ${status}.`
  return stage === 'ready' ? 'It never said that it was ready.' : 'Its start page did not answer.'
}

function toStart(before: number, after: number, failed: boolean): Build[] {
  // Half a pair decides nothing
  if (before !== after) return [before < after ? 'before' : 'after']
  return before === 0 || (before === 1 && failed) ? ['before', 'after'] : []
}

// Compare one set of starts, all empty or all with the same data. While `next` has work, `result` is what can be said if that never happens
export function startup(probes: Probe[]): { next: Build[]; result?: Startup } {
  const { before = [], after = [] } = Object.groupBy(probes, ({ build }) => build)
  const [oldStops, newStops] = [before, after].map((tries) => tries.flatMap(({ stop }) => stop ?? [])) as [Stop[], Stop[]]
  const open = { answer: 'could not check' as const, restsOn: [...oldStops, ...newStops].map(({ id }) => id) }
  const seeded = probes.some(({ data }) => data) ? ' with the old data' : ''

  const extension = [...oldStops, ...newStops].find(stop => stop.cause === 'extension')
  if (extension) {
    return {
      next: [],
      result: {
        ...open, title: 'A service the app needs failed', reason: 'does not start',
        details: extension.lastLines.join('\n') || 'An extension did not start.',
        remedy: 'Check the extension and the address in the recipe, and run this again.',
      },
    }
  }

  if (oldStops[0]) {
    const { stage, cause, exitCode } = oldStops[0]
    if (stage === 'data' && !seeded) {
      const failed: Open = {
        reason: 'does not start',
        details: exitCode === 137 ? 'It was killed before it finished saving.' : describe(oldStops[0]),
        remedy: 'let it finish saving and exit within ten seconds of SIGTERM, and run this again',
      }
      const found = cause === 'docker' && exitCode === 137 ? failed : trouble[cause] ?? failed
      return { next: [], result: { ...open, title: 'The data of the old build could not be saved', ...found } }
    }
    const found = trouble[cause] ?? {
      reason: 'does not start',
      details: describe(oldStops[0]),
      remedy: 'take an older build that starts, and run this again',
    }
    return { next: [], result: { ...open, title: `The old build does not start${seeded}, so there is nothing to compare the new one with`, ...found } }
  }

  const next = toStart(before.length, after.length, newStops.length > 0)
  if (!newStops[0]) return next.length ? { next } : { next, result: { answer: 'works' } }

  const failures = newStops.filter(({ cause }) => cause === 'app')
  const started = newStops.length < after.length
  // Trouble around the app that was gone the next time says nothing about the app
  if (!next.length && !failures[0] && started) return { next, result: { answer: 'works' } }
  if (!next.length && failures[0] && failures.length > 1) {
    return {
      next,
      result: {
        answer: 'broken',
        title: `The new build does not start${seeded}`,
        details: describe(failures[0]),
        restsOn: failures.map(({ id }) => id),
        before: before.map(({ attempt }) => attempt.id),
        failed: failures.length,
        tried: after.length,
      },
    }
  }

  const around = newStops.map(({ cause }) => trouble[cause]).find((found) => found !== undefined)
  if (around) return { next, result: { ...open, title: 'The new build could not be started here', ...around } }
  return {
    next,
    result: {
      ...open,
      title: (started ? 'The new build does not always start' : 'The new build did not start') + seeded,
      reason: 'not settled',
      details: `It failed ${newStops.length} of ${after.length} times. ${describe(newStops[0])}`,
      remedy: 'run this again to see whether it happens once more',
    },
  }
}
