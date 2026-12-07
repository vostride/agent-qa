import type {
  ClipboardEvidence,
  InputEvidence,
  OperationEvidence,
} from '@vostride/agent-qa-schema'

import type { ActionResult } from '../action-result.js'
import {
  CLIPBOARD_TEXT_LIMIT,
  CLIPBOARD_TRUNCATION_MARKER,
  readClipboardMeta,
  readDownloadMeta,
  readFillRefusalMeta,
  readFillSubmitMeta,
  readFillVerdictMeta,
  readIdempotentNoopMeta,
  readShellActionMeta,
  type ClipboardWriteMeta,
} from '../compound/metadata.js'

// Only the typed, masked evidence leaves; the adapter's raw download and clipboard keys do not.
export function takeOperationEvidence(
  execResult: ActionResult,
  mask: (value: string) => string,
  verb: string,
): { result: ActionResult; evidence?: OperationEvidence } {
  const evidence: OperationEvidence = {}
  const raw = execResult.metadata
  let result = execResult
  if (raw !== undefined && ('download' in raw || 'clipboard' in raw)) {
    const downloads = readDownloadMeta(execResult)
    const clipboard = readClipboardMeta(execResult)
    const { download: _download, clipboard: _clipboard, ...metadata } = raw
    void _download
    void _clipboard
    result = { ...execResult }
    if (Object.keys(metadata).length > 0) result.metadata = metadata
    else delete result.metadata
    if (downloads !== undefined) {
      evidence.downloads = downloads.map((download) => ({
        ...download,
        suggestedFilename: mask(download.suggestedFilename),
      }))
    }
    if (clipboard !== undefined) {
      evidence.clipboard = clipboard.map((write) => boundClipboardWrite(write, mask))
    }
  }
  const noop = readIdempotentNoopMeta(execResult)
  if (noop !== undefined) {
    const entry: InputEvidence = { verb, inputSent: false, currentState: mask(noop.currentState) }
    if (noop.property !== undefined) entry.property = noop.property
    evidence.input = [entry]
  } else {
    const input = deriveInputEvidence(execResult, verb)
    if (input !== undefined) evidence.input = [input]
  }
  return hasOperationEvidence(evidence) ? { result, evidence } : { result }
}

// Verdicts only, never typed text; inputSent is false only on positive evidence of no delivery.
function deriveInputEvidence(execResult: ActionResult, verb: string): InputEvidence | undefined {
  const fillVerdict = readFillVerdictMeta(execResult)
  const submit = readFillSubmitMeta(execResult)
  const refusal = readFillRefusalMeta(execResult)
  const shell = readShellActionMeta(execResult)
  if (!fillVerdict && !submit && !refusal && !shell) return undefined
  const unavailable = shell?.outcome === 'unavailable'
  const entry: InputEvidence = {
    verb: fillVerdict?.verb ?? refusal?.verb ?? shell?.verb ?? verb,
    inputSent: refusal === undefined && !unavailable,
  }
  if (fillVerdict) {
    entry.fillVerdict = fillVerdict.verdict
    if (fillVerdict.path) entry.inputPath = fillVerdict.path
    if (fillVerdict.secure) entry.secure = true
  }
  if (submit) {
    entry.submit = submit.outcome ?? (submit.sent ? 'sent' : 'not-sent')
    if (submit.reason) entry.submitReason = submit.reason
  }
  if (refusal) entry.unavailableReason = refusal.cause
  else if (unavailable && shell?.reason) entry.unavailableReason = shell.reason
  return entry
}

function hasOperationEvidence(evidence: OperationEvidence): boolean {
  return !!(evidence.downloads || evidence.clipboard || evidence.input)
}

// Masked first, so a secret is never cut into an unmaskable fragment, then bounded.
function boundClipboardWrite(
  write: ClipboardWriteMeta,
  mask: (value: string) => string,
): ClipboardEvidence {
  const text = mask(write.text)
  if (text.length <= CLIPBOARD_TEXT_LIMIT) return { ...write, text, truncated: false }
  const end = isHighSurrogate(text.charCodeAt(CLIPBOARD_TEXT_LIMIT - 1))
    ? CLIPBOARD_TEXT_LIMIT - 1
    : CLIPBOARD_TEXT_LIMIT
  return { ...write, text: text.slice(0, end) + CLIPBOARD_TRUNCATION_MARKER, truncated: true }
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}
