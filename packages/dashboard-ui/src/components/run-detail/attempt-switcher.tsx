import type { LucideIcon } from 'lucide-react'

import { LIVE_STEP_GLYPHS } from '@/components/live-step-row'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { useTranslation } from '@/i18n'
import { formatNumber } from '@/lib/format'
import { statusNameText } from '@/lib/live-step-row'
import type { AttemptOutcome, RunDetailAttemptView } from '@/lib/run-detail-view'
import { getRunStatusDescriptor, getStatusTextClassName } from '@/lib/status'
import { cn } from '@/lib/utils'

// The step table has no `timeout` key; a timed-out attempt takes the failed shape.
const ATTEMPT_GLYPHS = {
  passed: LIVE_STEP_GLYPHS.passed,
  failed: LIVE_STEP_GLYPHS.failed,
  timeout: LIVE_STEP_GLYPHS.failed,
  healed: LIVE_STEP_GLYPHS.healed,
  cancelled: LIVE_STEP_GLYPHS.cancelled,
  skipped: LIVE_STEP_GLYPHS.skipped,
  running: LIVE_STEP_GLYPHS.running,
} satisfies Record<AttemptOutcome, LucideIcon>

const ITEM_CLASS =
  'h-8 shrink-0 gap-1 px-2 text-xs text-muted-foreground focus-visible:z-10 ' +
  'data-[state=on]:bg-primary/10 data-[state=on]:text-foreground data-[state=on]:ring-1 ' +
  'data-[state=on]:ring-inset data-[state=on]:ring-primary/30'

export type AttemptSwitcherAttempt = Pick<RunDetailAttemptView, 'attempt' | 'outcome'>

export interface AttemptSwitcherProps {
  readonly handle: number
  readonly attempts: readonly AttemptSwitcherAttempt[]
  readonly runningAttempt?: number
  readonly selected: number
  readonly name?: string
  readonly onPick: (attempt: number) => void
}

export function AttemptSwitcher({
  handle,
  attempts,
  runningAttempt,
  selected,
  name,
  onPick,
}: AttemptSwitcherProps) {
  const { t } = useTranslation()
  const last = attempts.at(-1)
  if (attempts.length < 2 || !last) return null
  const current = attempts.some((entry) => entry.attempt === selected) ? selected : last.attempt

  return (
    <ToggleGroup
      type="single"
      variant="outline"
      size="sm"
      spacing={0}
      orientation="horizontal"
      data-attempt-switcher={handle}
      aria-label={name ? t('runDetail.attempts.labelFor', { name }) : t('runDetail.attempts.label')}
      value={String(current)}
      onValueChange={(value) => {
        // Radix sends an empty value when the selected item is pressed again.
        const picked = attempts.find((entry) => String(entry.attempt) === value)
        if (picked) onPick(picked.attempt)
      }}
    >
      {attempts.map((entry) => {
        const outcome = entry.attempt === runningAttempt ? 'running' : entry.outcome
        const Glyph = outcome ? ATTEMPT_GLYPHS[outcome] : LIVE_STEP_GLYPHS.pending
        const tone = getStatusTextClassName(getRunStatusDescriptor(outcome).tone)
        const number = formatNumber(entry.attempt + 1)
        const word = outcome ? statusNameText(outcome) : undefined
        return (
          <ToggleGroupItem
            key={entry.attempt}
            value={String(entry.attempt)}
            data-attempt={entry.attempt + 1}
            data-attempt-outcome={outcome}
            aria-label={
              word
                ? t('runDetail.attempts.itemName', { number, outcome: word })
                : t('runDetail.attempts.item', { number })
            }
            className={ITEM_CLASS}
          >
            <Glyph aria-hidden="true" className={cn('size-3.5', tone)} />
            <span className="font-medium">{t('runDetail.attempts.item', { number })}</span>
            {word && <span className="font-normal text-muted-foreground">{word}</span>}
          </ToggleGroupItem>
        )
      })}
    </ToggleGroup>
  )
}
