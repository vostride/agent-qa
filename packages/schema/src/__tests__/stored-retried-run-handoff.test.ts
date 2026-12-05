// Handoffs stored by the released 0.3.13 build and by main before attempts were listed still load.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { guardCompletedRunHandoff } from '../index'

interface StoredManifest {
  frozen: boolean
  files: { path: string; sha256: string; bytes: number }[]
  pins: {
    rerunOrigin: {
      testIndex: number
      attempt: number
      evidenceDigest: string
      decisions: {
        testIndex: number
        stepIndex: number
        decisionOrdinal: number
        screenStateHash: string
        evidenceDigest: string
      }[]
    }
  }
}

function readStored(folder: string) {
  const dir = new URL(`../../../../test-fixtures/${folder}/`, import.meta.url)
  return {
    folder,
    bytes: readFileSync(new URL('handoff.json', dir)),
    manifest: JSON.parse(readFileSync(new URL('MANIFEST.json', dir), 'utf8')) as StoredManifest,
  }
}

const stored = [readStored('retried-test-run'), readStored('retried-suite-run')]

describe.each(stored)('the stored handoff in $folder', ({ bytes, manifest }) => {
  const load = () => guardCompletedRunHandoff(JSON.parse(bytes.toString('utf8')))

  it('the manifest is frozen and the handoff matches its sha-256', () => {
    expect(manifest.frozen).toBe(true)
    expect(manifest.files.find(file => file.path === 'handoff.json')).toEqual({
      path: 'handoff.json',
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
    })
  })

  it('loads through the guard, its retried test carrying rerunOrigin and no attempts', () => {
    const handoff = load()
    const retried = handoff.tests.find(
      test => test.testIndex === manifest.pins.rerunOrigin.testIndex,
    )
    expect(retried?.isRerun).toBe(true)
    expect(retried?.rerunOrigin?.attempt).toBe(manifest.pins.rerunOrigin.attempt)
    expect(handoff.tests.every(test => !('attempts' in test))).toBe(true)
  })

  it("its rerunOrigin decisions match the manifest's pinned hashes", () => {
    const retried = load().tests.find(
      test => test.testIndex === manifest.pins.rerunOrigin.testIndex,
    )
    const origin = retried?.rerunOrigin
    expect(origin?.evidenceDigest).toBe(manifest.pins.rerunOrigin.evidenceDigest)
    expect(
      origin?.decisions.map(decision => ({
        testIndex: decision.testIndex,
        stepIndex: decision.stepIndex,
        decisionOrdinal: decision.decisionOrdinal,
        screenStateHash: decision.screenStateHash,
        evidenceDigest: decision.evidenceDigest,
      })),
    ).toEqual(manifest.pins.rerunOrigin.decisions)
  })
})
