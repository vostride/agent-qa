import type { Job, ToolCall } from './session.ts'

type CoverageJob = Extract<Job, { mode: 'coverage' }>
type Review = Extract<ToolCall, { name: 'review' }>['input']

// Only the runner knows which promises apply and can verify quotes against the saved builds.
function checkEvidence(
  { gaps, covered = [], irrelevant, because, diffRead }: Review, attempts: CoverageJob['attempts'], setup?: ReadonlySet<string>,
) {
  if (!diffRead) return 'Confirm that you read the whole diff.'
  if (irrelevant) {
    if (gaps.length || covered.length || attempts.some(a => a.expectation)) return 'Account for the cases that still apply.'
    if (!because) return 'Explain why the change touches neither running code nor a promise.'
    return
  }
  if (gaps.length && !because) return 'Say what has to hold for each missed case.'
  if (!gaps.length && !covered.length) return 'Give the observed results or cite what was missed.'

  const observed = new Map<string, CoverageJob['attempts'][number]>()
  const beforeUpdate = new Set<string>()
  for (const attempt of attempts) {
    const update = attempt.build === 'after' && attempt.steps.find(s => s.step.do === 'update')
    for (const item of Iterator.concat(attempt.looks ?? [], attempt.readings)) {
      if ('state' in item && item.state !== 'read' && item.state !== 'not there') continue
      observed.set(item.id, attempt)
      // A named result keeps the step that produced it, even when read after the switch.
      if (update && (update.result.outcome !== 'done' || (item.step ?? 0) < update.number)) beforeUpdate.add(item.id)
    }
  }
  for (const gap of gaps) {
    if (gap.from === 'page' && (gap.build === 'failing' || beforeUpdate.has(gap.observation) ||
      observed.get(gap.observation)?.build !== gap.build)) {
      return 'Cite an observation shown on the quoted build.'
    }
  }
  for (const { expectation, restsOn } of covered) {
    if (!attempts.some(a => a.expectation === expectation)) return 'Use an expectation ID from the attempts.'
    for (const id of restsOn) {
      const attempt = observed.get(id)
      if (attempt?.build !== 'after' || (attempt.expectation && attempt.expectation !== expectation)) {
        return 'Use readings or looks from the new build for this case.'
      }
    }
    if (restsOn.every(id => beforeUpdate.has(id))) return 'Include an observation from after the update.'
    if (restsOn.every(id => beforeUpdate.has(id) || setup?.has(id))) return 'Include an outcome on the new build as well as the setup or control.'
  }
}

export function coverageProof(job: CoverageJob) {
  const unread = new Map([['before', 0]])
  if (job.messages.some(m => m.from === 'fix')) unread.set('previous', 0)
  const pages = new Set<string>()
  return {
    pages,
    received(call: Extract<ToolCall, { name: 'diff' }>, text: string) {
      const { since = 'before', offset = 0, file } = call.input
      // A file or a later page alone cannot establish what else changed.
      if (file !== undefined || unread.get(since) !== offset) return
      pages.add(call.id)
      const next = /\n… Result shortened\. Continue with offset (\d+)\.\n$/.exec(text)
      if (next) unread.set(since, Number(next[1]))
      else unread.delete(since)
    },
    check(review: Review, setup?: ReadonlySet<string>) {
      for (const [since, offset] of unread) return `Read diff with ${JSON.stringify({ since, offset })} first.`
      return checkEvidence(review, job.attempts, setup)
    },
  }
}
