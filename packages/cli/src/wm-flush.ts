// Masks every value only here, at flush, and never throws, so the exit code is untouched.

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const WORKING_MEMORY_FLUSH_KIND = 'working-memory-flush'

/**
 * Structural view of one working-memory entry the flush needs. Kept local (not imported from
 * schema) so the surface package's dependency set stays unchanged — the store's `WorkingMemoryEntry`
 * satisfies it by construction.
 */
interface FlushEntry {
  key: string
  value: string
  kind: string
  provenance: string
  testIndex?: number
  stepIndex?: number
}

/**
 * Structural view of the run-scoped store at flush time (WM store's `entries`/`dispose` satisfy it).
 */
export interface WorkingMemoryFlushSource {
  entries(): readonly FlushEntry[]
  dispose(): void
}

export interface FlushWorkingMemoryOptions {
  /** Directory the CLI already owns (`.agent-qa/artifacts`); created if missing. */
  artifactsDir: string
  /** The run redactor's mask, applied to every value. */
  mask?: (value: string) => string
  // The zero-based attempt whose memory this is; set when a run has more than one attempt.
  attempt?: number
  // False for an ended attempt whose store the next attempt still uses.
  dispose?: boolean
}

export interface FlushWorkingMemoryResult {
  /** Path of the written artifact (empty string only if the write itself failed — never throws). */
  path: string
  /** Number of entries the store held at flush time. */
  entriesWritten: number
}

/**
 * Flush the run-scoped working memory with every value masked, then dispose the store unless told
 * not to. Resolves best-effort: a failed write leaves `path` empty.
 */
export async function flushWorkingMemory(
  store: WorkingMemoryFlushSource,
  options: FlushWorkingMemoryOptions,
): Promise<FlushWorkingMemoryResult> {
  const { artifactsDir, mask = (value: string) => value, attempt } = options

  try {
    const entries = [...store.entries()]
    const flushedAt = new Date().toISOString()
    const artifactEntries = entries.map((entry) => {
      let value: string
      try {
        value = mask(entry.value)
      } catch {
        // A misbehaving mask must never leak a raw value — fall back to a coded blank.
        value = '[mask-error]'
      }
      const out: FlushEntry = {
        key: entry.key,
        value,
        kind: entry.kind,
        provenance: entry.provenance,
      }
      if (entry.testIndex !== undefined) out.testIndex = entry.testIndex
      if (entry.stepIndex !== undefined) out.stepIndex = entry.stepIndex
      return out
    })

    const artifact = {
      kind: WORKING_MEMORY_FLUSH_KIND,
      flushedAt,
      ...(attempt === undefined ? {} : { attempt }),
      entryCount: entries.length,
      entries: artifactEntries,
    }
    const attemptPart = attempt === undefined ? '' : `attempt-${attempt + 1}-`

    let path = ''
    try {
      await mkdir(artifactsDir, { recursive: true })
      path = join(
        artifactsDir,
        `working-memory-flush-${attemptPart}${flushedAt.replace(/[:.]/g, '-')}.json`,
      )
      await writeFile(path, JSON.stringify(artifact, null, 2), 'utf8')
    } catch {
      // Best-effort: a failed write must not crash run teardown.
      path = ''
    }

    return { path, entriesWritten: entries.length }
  } finally {
    // Disposal runs on the clean path and any error path, unless the caller keeps the store.
    if (options.dispose !== false) {
      try {
        store.dispose()
      } catch {
        /* disposal must never throw out of teardown */
      }
    }
  }
}
