import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { text } from 'node:stream/consumers'
import { stripVTControlCharacters } from 'node:util'
import { exitCode, render } from '../../packages/runner/src/report.ts'
import { loadRun, type Run } from '../../packages/runner/src/store.ts'
import { pair } from './prepare.ts'

type Suite = Pick<Parameters<typeof pair>[0], 'base' | 'recipe'> & {
  changes: ReadonlyMap<string, readonly string[]> // change patch → independent fixes
}
type Result = { run: Run, code: number | null, output: string, progress: string }
type Round = { revision: string, results: (Result & { patch: string })[] }
type Expected = { answer: Run['answer'], evidence: (run: Run) => boolean }

async function verify(file: string): Promise<Result> {
  const child = spawn('pnpm', ['verify', file], { stdio: ['ignore', 'pipe', 'pipe'] })
  const [output, progress, [code]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, 'close')])
  const folder = /^Everything it did: (runs\/[1-9]\d*) · /m.exec(output)?.[1]
  assert(folder, `No saved result from pnpm verify (exit ${code}).\n${progress}`)
  const run = await loadRun(folder)
  assert((await readFile(folder + '/' + run.input)).equals(await readFile(file)), 'The saved input belongs to another run')
  return { run, code, output, progress }
}

// Run all changes first. Only this round can supply the preceding run for a fix.
export async function* evaluate({ base, recipe, changes }: Suite, command = verify) {
  const repairs: { change: string, fix: string, earlier: string }[] = []
  async function play(change: string, fix?: string, earlier?: string) {
    await using sample = await pair({ base, change, fix, earlier, recipe })
    const result = await command(sample.file)
    assert.equal(result.run.earlier, earlier)
    return { patch: fix ?? change, ...result }
  }
  for (const [change, fixes] of changes) {
    const result = await play(change)
    for (const fix of fixes) repairs.push({ change, fix, earlier: 'runs/' + result.run.id })
    yield result
  }
  for (const { change, fix, earlier } of repairs) yield await play(change, fix, earlier)
}

function matches({ run, code, output }: Result, expected?: Expected) {
  if (run.stop || run.gaps.some(g => g.reason === 'no model')) return false
  // An unrelated failure can have the right exit code and verdict.
  return expected?.answer === run.answer && code === exitCode(run.answer) &&
    stripVTControlCharacters(output) === stripVTControlCharacters(render(run)) + '\n' && expected.evidence(run)
}

// Load the answer key only after the commands have closed.
export function consecutive(rounds: Round[], key: ReadonlyMap<string, Expected>) {
  let count = 0
  let last: string | undefined
  const seen = new Set<string>()
  for (const { revision, results } of rounds) {
    if (revision !== last) count = 0
    last = revision
    const missing = new Set(key.keys())
    let correct = !!revision && key.size > 0 && results.length === key.size
    for (const result of results) {
      const { patch, run } = result
      if (seen.has(run.id) || !missing.delete(patch) || !matches(result, key.get(patch))) correct = false
      seen.add(run.id)
    }
    count = correct ? count + 1 : 0
  }
  return count
}
