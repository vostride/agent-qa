import type { LucideIcon } from 'lucide-react'
import { useState, type KeyboardEvent, type ReactNode } from 'react'

import { LIVE_STEP_GLYPHS } from '@/components/live-step-row'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useTranslation } from '@/i18n'
import { formatNumber } from '@/lib/format'
import { statusNameText } from '@/lib/live-step-row'
import type { AttemptOutcome, RunDetailAttemptView } from '@/lib/run-detail-view'
import { getRunStatusDescriptor, getStatusTextClassName } from '@/lib/status'
import { cn, formatDuration } from '@/lib/utils'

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

const TRIGGER_CLASS =
  'h-8 w-fit shrink-0 gap-2 px-2 text-xs ' +
  'data-[attempt-earlier]:bg-primary/10 data-[attempt-earlier]:inset-ring-1 ' +
  'data-[attempt-earlier]:inset-ring-primary/30 dark:data-[attempt-earlier]:bg-primary/10 ' +
  'dark:data-[attempt-earlier]:hover:bg-primary/10'

// Radix picks by type-ahead on the closed trigger; every label starts with the same word, so one
// stray letter would swap the attempt. This is Radix's own type-ahead test, less Space.
function stopTypeAhead(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.ctrlKey || event.altKey || event.metaKey) return
  if (event.key.length === 1 && event.key !== ' ') event.preventDefault()
}

export type AttemptPickerAttempt = Pick<RunDetailAttemptView, 'attempt' | 'outcome' | 'durationMs'>

export interface AttemptPickerProps {
  readonly handle: number
  readonly attempts: readonly AttemptPickerAttempt[]
  readonly runningAttempt?: number
  readonly selected: number
  readonly name?: string
  readonly onPick: (attempt: number) => void
  readonly showDuration?: boolean
}

function AttemptGlyph({ outcome }: { readonly outcome?: AttemptOutcome }) {
  const Glyph = outcome ? ATTEMPT_GLYPHS[outcome] : LIVE_STEP_GLYPHS.pending
  const tone = getStatusTextClassName(getRunStatusDescriptor(outcome).tone)
  return <Glyph aria-hidden="true" className={cn('size-3.5', tone)} />
}

export function AttemptPicker({
  handle,
  attempts,
  runningAttempt,
  selected,
  name,
  onPick,
  showDuration = true,
}: AttemptPickerProps) {
  const { t } = useTranslation()
  const last = attempts.at(-1)
  if (attempts.length < 2 || !last) return null

  const outcomeOf = (entry: AttemptPickerAttempt) =>
    entry.attempt === runningAttempt ? 'running' : entry.outcome
  const labelOf = (entry: AttemptPickerAttempt) =>
    t('runDetail.attempts.item', { number: formatNumber(entry.attempt + 1) })
  const current = attempts.find((entry) => entry.attempt === selected) ?? last
  const currentOutcome = outcomeOf(current)
  const isLatest = current.attempt === last.attempt
  const latest = t('runDetail.attempts.latest')

  return (
    <Select
      value={String(current.attempt)}
      onValueChange={(value) => {
        const picked = attempts.find((entry) => String(entry.attempt) === value)
        if (picked && picked.attempt !== current.attempt) onPick(picked.attempt)
      }}
    >
      <SelectTrigger
        size="sm"
        className={TRIGGER_CLASS}
        data-attempt-switcher={handle}
        data-attempt-selected={current.attempt + 1}
        data-attempt-outcome={currentOutcome}
        data-attempt-earlier={isLatest ? undefined : ''}
        aria-label={
          name ? t('runDetail.attempts.labelFor', { name }) : t('runDetail.attempts.label')
        }
        onKeyDown={stopTypeAhead}
      >
        <SelectValue>
          <AttemptGlyph outcome={currentOutcome} />
          <span className="font-medium text-foreground">{labelOf(current)}</span>
          {currentOutcome && <span className="sr-only">{statusNameText(currentOutcome)}</span>}
          {isLatest && <span className="text-muted-foreground">{latest}</span>}
        </SelectValue>
      </SelectTrigger>
      <SelectContent position="popper" align="start" className="min-w-56">
        {[...attempts].reverse().map((entry) => {
          const outcome = outcomeOf(entry)
          const first = entry.attempt === last.attempt
          return (
            <SelectItem
              key={entry.attempt}
              value={String(entry.attempt)}
              textValue={labelOf(entry)}
              data-attempt={entry.attempt + 1}
              data-attempt-outcome={outcome}
              data-attempt-latest={first ? '' : undefined}
              className="text-xs *:[span]:last:flex-1"
            >
              <AttemptGlyph outcome={outcome} />
              <span className="font-medium text-foreground">{labelOf(entry)}</span>
              {first && <span className="text-muted-foreground">{latest}</span>}
              <span className="ml-auto flex items-center gap-2 pl-4 text-muted-foreground">
                {outcome && <span>{statusNameText(outcome)}</span>}
                {showDuration && (
                  <span className="min-w-12 text-right tabular-nums">
                    {entry.durationMs === undefined ? '' : formatDuration(entry.durationMs)}
                  </span>
                )}
              </span>
            </SelectItem>
          )
        })}
      </SelectContent>
    </Select>
  )
}

export interface AttemptsBlockProps extends AttemptPickerProps {
  readonly variant: 'pane' | 'tree'
  readonly unitName?: string
  readonly trailing?: ReactNode
}

const BLOCK_CHROME: Record<AttemptsBlockProps['variant'], string> = {
  pane: 'flex-wrap border-b',
  tree: 'mt-3 flex-nowrap border-y border-border/60 bg-muted/15',
}

export function AttemptsBlock({
  variant,
  unitName,
  trailing,
  onPick,
  ...picker
}: AttemptsBlockProps) {
  const { t } = useTranslation()
  const [announced, setAnnounced] = useState<number>()
  if (picker.attempts.length < 2) return <>{trailing}</>
  const number = announced === undefined ? undefined : formatNumber(announced + 1)

  return (
    <div
      data-attempts-block
      className={cn('flex shrink-0 items-center gap-2 px-3 py-2', BLOCK_CHROME[variant])}
    >
      {unitName && (
        <span title={unitName} className="min-w-0 truncate text-xs font-medium text-foreground">
          {unitName}
        </span>
      )}
      <AttemptPicker
        {...picker}
        onPick={(attempt) => {
          setAnnounced(attempt)
          onPick(attempt)
        }}
      />
      {trailing}
      <span role="status" aria-live="polite" className="sr-only">
        {number === undefined
          ? ''
          : picker.name
            ? t('runDetail.attempts.showingFor', { number, name: picker.name })
            : t('runDetail.attempts.showing', { number })}
      </span>
    </div>
  )
}
