import type { LucideIcon } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'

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

function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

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
  const group = useRef<HTMLDivElement>(null)
  const last = attempts.at(-1)
  const current =
    last && !attempts.some((entry) => entry.attempt === selected) ? last.attempt : selected

  // Only the group's own row moves: scrollIntoView would also scroll the tree and the pane.
  useEffect(() => {
    const item = group.current?.querySelector<HTMLElement>(`[data-attempt="${current + 1}"]`)
    const scroller = group.current?.parentElement
    if (!item || !scroller) return
    const overflow = getComputedStyle(scroller).overflowX
    if (overflow !== 'auto' && overflow !== 'scroll') return
    const box = scroller.getBoundingClientRect()
    const at = item.getBoundingClientRect()
    const left =
      at.left < box.left ? at.left - box.left : at.right > box.right ? at.right - box.right : 0
    if (left !== 0) {
      scroller.scrollBy?.({ left, behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
    }
  }, [current, attempts.length])

  if (attempts.length < 2 || !last) return null

  return (
    <ToggleGroup
      ref={group}
      type="single"
      variant="outline"
      size="sm"
      spacing={0}
      orientation="horizontal"
      className="flex-nowrap"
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
            {word && (
              <span className="font-normal text-muted-foreground @max-[22rem]/attempts:hidden">
                {word}
              </span>
            )}
          </ToggleGroupItem>
        )
      })}
    </ToggleGroup>
  )
}

export interface AttemptsBlockProps extends AttemptSwitcherProps {
  readonly variant: 'pane' | 'tree'
  readonly unitName?: string
  readonly summary?: ReactNode
  readonly earlierNote?: ReactNode
  readonly liveNote?: ReactNode
}

const BLOCK_CHROME: Record<AttemptsBlockProps['variant'], string> = {
  pane: 'border-b',
  tree: 'mt-3 border-y border-border/60 bg-muted/15',
}

export function AttemptsBlock({
  variant,
  unitName,
  summary,
  earlierNote,
  liveNote,
  onPick,
  ...switcher
}: AttemptsBlockProps) {
  const { t } = useTranslation()
  const [announced, setAnnounced] = useState<number>()
  if (switcher.attempts.length < 2) return null
  const number = announced === undefined ? undefined : formatNumber(announced + 1)

  return (
    <div
      data-attempts-block
      className={cn(
        '@container/attempts flex shrink-0 flex-col gap-2 px-3 py-2',
        BLOCK_CHROME[variant],
      )}
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {unitName && (
          <span className="min-w-0 truncate text-xs font-medium text-foreground">{unitName}</span>
        )}
        <div className="min-w-0 overflow-x-auto p-1">
          <AttemptSwitcher
            {...switcher}
            onPick={(attempt) => {
              setAnnounced(attempt)
              onPick(attempt)
            }}
          />
        </div>
        {summary && (
          <span data-attempt-summary className="ml-auto text-xs text-muted-foreground tabular-nums">
            {summary}
          </span>
        )}
      </div>
      {earlierNote && (
        <p data-attempts-earlier-note className="text-xs text-muted-foreground">
          {earlierNote}
        </p>
      )}
      {liveNote && <p className="text-xs text-muted-foreground">{liveNote}</p>}
      <span role="status" aria-live="polite" className="sr-only">
        {number === undefined
          ? ''
          : switcher.name
            ? t('runDetail.attempts.showingFor', { number, name: switcher.name })
            : t('runDetail.attempts.showing', { number })}
      </span>
    </div>
  )
}
