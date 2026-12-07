import type { ReactNode } from 'react'

import { LiveStepRowView } from '@/components/live-step-row'
import { t, useTranslation } from '@/i18n'
import { liveRowShown, statusNameText } from '@/lib/live-step-row'
import { DID_NOT_RUN_NOTE, type MemberRow, type LiveStepRow } from '@/lib/run-stream-reducer'

// Status-only and inert: the props carry no field for reasoning, and only rows with text are drawn.

/** The honest word for a live steps pane that has no row yet. */
export const STEPS_EMPTY_TEXT = () => t('live.steps.empty')

const MEMBER_HEADER_CLASS =
  'flex items-center gap-2 border-b bg-muted/30 px-3 py-1.5 text-xs font-medium'

// A retried unit of a run with several units: its attempts block above its first member.
export interface StepListUnit {
  handle: number
  testIndexes: readonly number[]
  head: ReactNode
}

export interface StepListProps {
  members: readonly MemberRow[]
  steps: readonly LiveStepRow[]
  terminal: boolean
  units?: readonly StepListUnit[]
}

export function StepList({ members, steps, terminal, units = [] }: StepListProps) {
  const { t } = useTranslation()
  // The reducer stores its own note as a code; any other note is shown as it arrived.
  const noteText = (note: string) =>
    note === DID_NOT_RUN_NOTE ? t('runDetail.member.didNotRun') : note
  const memberIndices = [...new Set([...members.map((m) => m.testIndex), ...steps.map((s) => s.testIndex)])].sort(
    (a, b) => a - b,
  )
  const anyMemberSettled = members.some((member) => member.outcome !== undefined || member.note !== undefined)
  // The empty state is a claim about a LIVE stream that has produced no row. Once a member has
  // settled, `did not run` is the honest word and "waiting" would be a lie about a member that is
  // never going to start.
  const drawnRows = (testIndex: number) =>
    steps.filter((row) => row.testIndex === testIndex && liveRowShown(row))
  const drawnCount = steps.filter(liveRowShown).length
  const showEmpty = drawnCount === 0 && !anyMemberSettled && !terminal && units.length === 0
  const unitOf = (testIndex: number) => units.find((unit) => unit.testIndexes.includes(testIndex))
  const showMemberHeader = (testIndex: number) =>
    memberIndices.length > 1 || unitOf(testIndex) !== undefined

  if (showEmpty) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <p data-steps-empty className="p-6 text-sm text-muted-foreground">
          {STEPS_EMPTY_TEXT()}
        </p>
      </div>
    )
  }

  const memberBlock = (testIndex: number) => {
    const member = members.find((item) => item.testIndex === testIndex)
    const rows = drawnRows(testIndex)
    return (
      <div key={testIndex} data-member={String(testIndex)}>
        {showMemberHeader(testIndex) ? (
          <h3 className={MEMBER_HEADER_CLASS}>
            <span className="min-w-0 truncate">
              {member?.name || t('live.steps.memberFallback', { number: testIndex })}
            </span>
            {member?.note !== undefined && (
              <span data-member-note className="shrink-0 text-muted-foreground">
                {noteText(member.note)}
              </span>
            )}
            {member?.outcome !== undefined && (
              <span data-member-outcome={member.outcome} className="shrink-0 text-muted-foreground">
                {statusNameText(member.outcome)}
              </span>
            )}
          </h3>
        ) : (
          member?.note !== undefined && (
            <p data-member-note className="px-3 py-2 text-sm text-muted-foreground">
              {noteText(member.note)}
            </p>
          )
        )}
        {rows.length > 0 && (
          <ul className="flex flex-col">
            {rows.map((row) => (
              <LiveStepRowView
                key={`${String(row.testIndex)}:${String(row.stepIndex)}`}
                row={row}
              />
            ))}
          </ul>
        )}
      </div>
    )
  }

  const drawn = new Set<number>()

  return (
    <div className="flex h-full min-h-0 flex-col">
      {memberIndices.map((testIndex) => {
        const unit = unitOf(testIndex)
        if (unit === undefined) return memberBlock(testIndex)
        if (drawn.has(unit.handle)) return null
        drawn.add(unit.handle)
        return (
          <div key={`unit-${String(unit.handle)}`} data-attempt-unit={unit.handle}>
            {unit.head}
            <div className="ml-2 border-l border-border/70">
              {memberIndices.filter((index) => unitOf(index) === unit).map(memberBlock)}
            </div>
          </div>
        )
      })}
    </div>
  )
}
