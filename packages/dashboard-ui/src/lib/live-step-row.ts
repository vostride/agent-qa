import { t } from '@/i18n'
import { textTable } from '@/i18n/text-table'
import { formatNumber } from '@/lib/format'
import type { EndedAttempt, LiveStepRow, MemberRow, RetryFact } from '@/lib/run-stream-reducer'

const STATUS_NAMES: Readonly<Record<string, string>> = textTable({
  idle: () => t('status.name.idle'),
  pending: () => t('status.name.pending'),
  running: () => t('status.name.running'),
  cancelling: () => t('status.name.cancelling'),
  passed: () => t('status.name.passed'),
  failed: () => t('status.name.failed'),
  healed: () => t('status.name.healed'),
  flaky: () => t('status.name.flaky'),
  skipped: () => t('status.name.skipped'),
  cancelled: () => t('status.name.cancelled'),
  timeout: () => t('status.name.timeout'),
})

// A status the table does not name is shown as it arrived.
export function statusNameText(status: string): string {
  return Object.hasOwn(STATUS_NAMES, status) ? (STATUS_NAMES[status] as string) : status
}

// A live label is shown as written, an old `<SECRET_n>` included.
export function liveLabelText(raw: string): string {
  return raw
}

// A row with empty or whitespace text is not drawn, so no surface paints a `step N` placeholder.
export function liveRowShown(row: Pick<LiveStepRow, 'text'>): boolean {
  // The text arrived as JSON from another process, so a producer that sent none is not drawn
  // rather than throwing here.
  return typeof row.text === 'string' && row.text.trim() !== ''
}

// What the terminal prints when a retry begins; the reason stays in the earlier attempt's banner.
export function retryLineText(
  handle: number,
  fact: RetryFact,
  ended: EndedAttempt | undefined,
  members: Readonly<Record<number, MemberRow>>,
): string {
  const suite = fact.failedTestIndex !== undefined || fact.failedTestName !== undefined
  const testIndex = fact.failedTestIndex ?? handle
  const test =
    fact.failedTestName ||
    ended?.members[testIndex]?.name ||
    members[testIndex]?.name ||
    t('live.run.testFallback', { number: formatNumber(testIndex + 1) })
  const failed = ended?.steps.find(
    (row) =>
      row.status === 'failed' &&
      (fact.failedTestIndex === undefined || row.testIndex === fact.failedTestIndex),
  )
  const slots = {
    test,
    attempt: formatNumber(fact.attempt + 1),
    total: formatNumber(fact.maxAttempts),
  }
  if (failed === undefined) {
    return suite ? t('live.run.retry.suite', slots) : t('live.run.retry.test', slots)
  }
  const atStep = { ...slots, step: formatNumber(failed.stepIndex + 1) }
  return suite ? t('live.run.retry.suiteAtStep', atStep) : t('live.run.retry.testAtStep', atStep)
}
