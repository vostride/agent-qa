import { createContext, useCallback, useContext, useEffect, useState } from 'react'
import { asRunId, type EvidenceKind } from '@vostride/agent-qa-schema'
import { fetchRunEvidence, type RunEvidenceRead } from '@/lib/api'

export const EVIDENCE_FETCH_DEBOUNCE_MS = 250

// The zero-based attempt every evidence read below names; none reads the last attempt.
export const EvidenceAttemptContext = createContext<number | undefined>(undefined)

export interface EvidenceRecordsKey {
  runId: string
  testIndex: number
  stepIndex: number
  kind: EvidenceKind
  subActionIndex?: number
}

export function useEvidenceRecords(key: EvidenceRecordsKey | null, enabled: boolean) {
  const runId = key?.runId
  const testIndex = key?.testIndex
  const stepIndex = key?.stepIndex
  const kind = key?.kind
  const subActionIndex = key?.subActionIndex
  const attempt = useContext(EvidenceAttemptContext)
  const [retries, setRetries] = useState(0)
  const address = JSON.stringify(
    [enabled, runId, testIndex, stepIndex, kind, subActionIndex, attempt ?? null, retries],
  )
  const [result, setResult] = useState<{ address: string; read?: RunEvidenceRead }>({ address })
  if (result.address !== address) setResult({ address })
  const retry = useCallback(() => setRetries(value => value + 1), [])
  useEffect(() => {
    if (!enabled || !runId || testIndex === undefined || stepIndex === undefined || !kind) return
    let cancelled = false
    const timer = setTimeout(() => {
      void fetchRunEvidence({ runId: asRunId(runId), testIndex, stepIndex, kind,
        ...(subActionIndex === undefined ? {} : { subActionIndex }),
        ...(attempt === undefined ? {} : { attempt }) })
        .catch((error: unknown): RunEvidenceRead => ({ kind: 'failed', error: error instanceof Error ? error.message : String(error) }))
        .then(read => { if (!cancelled) setResult({ address, read }) })
    }, EVIDENCE_FETCH_DEBOUNCE_MS)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [enabled, runId, testIndex, stepIndex, kind, subActionIndex, address, attempt, retries])
  const read: 'idle' | 'loading' | RunEvidenceRead = !enabled || !key ? 'idle'
    : !runId ? { kind: 'failed', error: 'Missing run address' }
      : result.address === address && result.read ? result.read : 'loading'
  return { read, retry }
}
