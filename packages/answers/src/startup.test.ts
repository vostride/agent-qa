import { expect, test } from 'vitest'
import type { Build, Cause, Probe, Stop } from '@vostride/protocol/base'
import { startup } from './startup.ts'

// Each letter pair is one round: the old build, then the new one. “-” started, and everything else names the cause
type Outcome = '-' | Cause
function played(...rounds: [Outcome, Outcome][]): Probe[] {
  return rounds.flat().map((outcome, index) => {
    const attempt = { id: `a${index + 1}`, purpose: 'start' as const }
    const build: Build = index % 2 ? 'after' : 'before'
    if (outcome === '-') return { attempt, build }
    const stop = { id: `s${index + 1}`, attempt, build, stage: 'start' as const, command: ['node', 'notes.mjs'], cause: outcome, exitCode: index + 1, lastLines: [] }
    return { attempt, build, stop }
  })
}

test.each([
  ['nothing has been tried', played(), { next: ['before', 'after'] }],
  ['both start', played(['-', '-']), { answer: 'works' }],
  ['only the new one fails once', played(['-', 'app']), { next: ['before', 'after'] }],
  ['only the new one meets a full disk once', played(['-', 'disk']), { next: ['before', 'after'] }],
  ['only the new one fails twice', played(['-', 'app'], ['-', 'app']), { answer: 'broken', failed: 2, tried: 2, restsOn: ['s2', 's4'], before: ['a1', 'a3'] }],
  ['the new one fails once and then starts', played(['-', 'app'], ['-', '-']), { answer: 'could not check', reason: 'not settled', restsOn: ['s2'] }],
  ['trouble with Docker is gone the next time', played(['-', 'docker'], ['-', '-']), { answer: 'works' }],
  ['the new one fails once and once Docker does', played(['-', 'app'], ['-', 'docker']), { answer: 'could not check', reason: 'does not start', restsOn: ['s2', 's4'] }],
  ['the same the other way round', played(['-', 'docker'], ['-', 'app']), { answer: 'could not check', reason: 'does not start', restsOn: ['s2', 's4'] }],
  ['the new one wants the internet twice', played(['-', 'network'], ['-', 'network']), { answer: 'could not check', reason: 'needs internet' }],
  ['the new one prints another line twice', played(['-', 'recipe'], ['-', 'recipe']), { answer: 'could not check', reason: 'does not fit' }],
  ['a volume would add a folder', played(['-', 'volume'], ['-', 'volume']), { answer: 'could not check', reason: 'does not fit', remedy: 'use an image without that volume, and run this again' }],
  ['the old one fails', played(['app', '-']), { answer: 'could not check', reason: 'does not start', restsOn: ['s1'] }],
  ['both fail', played(['app', 'app']), { answer: 'could not check', reason: 'does not start', restsOn: ['s1', 's2'] }],
  ['the old one fails the second time', played(['-', 'app'], ['app', 'app']), { answer: 'could not check', reason: 'does not start', restsOn: ['s3', 's2', 's4'] }],
])('%s', (_name, probes, expected) => {
  const wanted = 'next' in expected ? expected : { next: [], result: expected }
  expect(startup(probes)).toMatchObject(wanted)
  expect(startup(probes).result?.answer).toBe(startup(probes.toReversed()).result?.answer)
})

test.each([
  ['only the old one has started', played(['-', '-']).slice(0, 1), ['after'], undefined],
  ['only the new one has started', played(['-', '-']).slice(1), ['before'], undefined],
  ['the new one failed once', played(['-', 'app']), ['before', 'after'], { answer: 'could not check', title: 'The new build did not start', reason: 'not settled', restsOn: ['s2'] }],
  ['Docker failed once', played(['-', 'docker']), ['before', 'after'], { answer: 'could not check', reason: 'does not start', restsOn: ['s2'] }],
  ['the new one failed again, and the old one was not started again', played(['-', 'app'], ['-', 'app']).toSpliced(2, 1), ['before'], { answer: 'could not check', reason: 'not settled', restsOn: ['s2', 's4'] }],
])('stopped when %s: that proves nothing yet', (_name, probes, next, result) => {
  expect(startup(probes).next).toEqual(next)
  if (result) expect(startup(probes).result).toMatchObject(result)
  else expect(startup(probes).result).toBeUndefined()
})

test.each(['dependency', 'disk', 'docker', 'memory', 'network', 'permission', 'recipe', 'volume'] as const)('%s is never a bug of the app', (cause) => {
  expect(startup(played(['-', cause], ['-', cause])).result?.answer).toBe('could not check')
  expect(startup(played([cause, 'app'])).result?.answer).toBe('could not check')
})

test('it says what happened', () => {
  const [old] = played(['app', '-'])
  const says = (more: Partial<Stop>) => startup([{ ...old!, stop: { ...old!.stop!, exitCode: undefined, ...more } }]).result
  expect(says({ exitCode: 3 })).toMatchObject({ details: 'It ended with exit code 3.' })
  expect(says({ stage: 'page', status: 500 })).toMatchObject({ details: 'Its start page answered with status 500.' })
  expect(says({ stage: 'page' })).toMatchObject({ details: 'Its start page did not answer.' })
  expect(says({ stage: 'ready' })).toMatchObject({ details: 'It never said that it was ready.' })
})
