import { mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  CLI_ENTRY,
  REBUILD_INSTRUCTION,
  buildFreshness,
  cleanupTempRoots,
  spawnCollecting,
  trackTempRoot,
  type SpawnOutcome,
} from './conformance/spawned-chat.js'

afterEach(() => {
  cleanupTempRoots()
})

const SPAWN_BUDGET_MS = 60_000

// The folder holds no config file, so a refusal that came after the config loaded would print
// the missing-config error instead of the line.
function emptyProject(label: string): string {
  const freshness = buildFreshness()
  expect(
    { missing: freshness.missing, stale: freshness.stale },
    `these cells drive the built CLI: ${REBUILD_INSTRUCTION}`,
  ).toEqual({ missing: [], stale: [] })
  return trackTempRoot(mkdtempSync(join(tmpdir(), `agent-qa-run-flags-${label}-`)))
}

async function builtRun(root: string, args: readonly string[]): Promise<SpawnOutcome> {
  const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'agent-qa-run-flags-home-')))
  return await spawnCollecting(root, [CLI_ENTRY, 'run', ...args], {
    HOME: home,
    USERPROFILE: home,
  })
}

function filesUnder(root: string): string[] {
  return readdirSync(root, { recursive: true, encoding: 'utf8' }).sort()
}

describe('agent-qa run refuses the removed recording flags with the --video line to type', () => {
  it.each([
    ['--record', '--record was removed: use --video always.'],
    ['--no-record', '--no-record was removed: use --video never.'],
  ])(
    '%s prints its line, suggests nothing, exits 2 and writes nothing',
    async (flag, line) => {
      const root = emptyProject(flag.replace(/^-+/u, ''))
      const before = filesUnder(root)

      const outcome = await builtRun(root, [flag])
      const text = `${outcome.stdout}\n${outcome.stderr}`

      expect(outcome.code, text).toBe(2)
      expect(outcome.stderr.split('\n'), text).toContain(line)
      expect(text).not.toContain('Did you mean')
      expect(filesUnder(root)).toEqual(before)
    },
    SPAWN_BUDGET_MS,
  )
})
