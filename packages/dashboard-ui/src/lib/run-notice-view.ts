import type { RunDetailProjection } from '@vostride/agent-qa-schema'

import { t } from '@/i18n'
import { textTable } from '@/i18n/text-table'

export const RUN_NOTICE_COPY = textTable({
  message: () => t('runDetail.notice.message'),
  dismiss: () => t('runDetail.notice.dismiss'),
})

export function runNoticeDismissKey(runId: string): string {
  return `agent-qa.run-detail.notice-dismissed:${runId}`
}

function unavailable(entry: { state: string; reason?: string; evidenceIncomplete?: boolean } | undefined): boolean {
  return entry?.state === 'absent' && entry.reason === 'unavailable' && entry.evidenceIncomplete !== true
}

export function isPreMilestoneRun(detail: RunDetailProjection): boolean {
  return detail.steps.length > 0
    && detail.steps.every(step => unavailable(step.evidence?.variables)
      && unavailable(step.evidence?.network) && unavailable(step.evidence?.console)
      && unavailable(step.evidence?.a11y))
    && detail.subActions.every(subAction => unavailable(subAction.ariaEvidence))
    && detail.members.every(member => unavailable(member.recording))
}

export function attemptsNotKeptDismissKey(runId: string): string {
  return `agent-qa.run-detail.attempts-not-kept-dismissed:${runId}`
}

// A retried run recorded before earlier attempts were kept holds the last attempt's rows only.
export function earlierAttemptsNotKept(detail: RunDetailProjection): boolean {
  const earlier = detail.earlierAttempts
  const keptEarlier = earlier !== undefined
    && (earlier.members.length > 0 || earlier.steps.length > 0 || earlier.subActions.length > 0)
  return !keptEarlier && detail.members.some(member => member.attempts > 1)
}
