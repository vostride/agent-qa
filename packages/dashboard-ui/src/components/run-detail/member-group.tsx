// Presentational: the note, `failureSummary` and the verdict block sit side by side, unmerged.

import { useState, type ReactNode } from "react"
import { ChevronRight, Unplug } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useTranslation } from "@/i18n"
import { VerdictBlock } from "@/components/run-detail/verdict-block"
import { MarkGlyph } from "@/components/run-detail/feedback-entry"
import { feedbackAddress } from "@/lib/feedback-view"
import type { MemberVerdictView } from "@/lib/analysis-view"
import { statusBadgeLook } from "@/lib/status"
import { cn } from "@/lib/utils"
import {
  flakyPhrase,
  infrastructureCauseSentence,
  memberDisplayName,
  memberHandleLabel,
  memberNote,
  type MemberFlakiness,
  type RunDetailGroup,
} from "@/lib/run-detail-view"

interface MemberGroupProps {
  group: RunDetailGroup
  /** Whether this run has more than one member — a single-member run gets no grouping chrome. */
  showChrome: boolean
  // Absent is the common case and renders no block.
  verdict?: MemberVerdictView
  // An earlier attempt draws no verdict, no mark and no flaky wording: all belong to the last.
  earlierAttempt?: boolean
  flaky?: MemberFlakiness
  // Optional with a no-op default, so a group mounted without them clicks nowhere.
  onCitedStep?: (testIndex: number, stepIndex: number) => void
  onSelectMember?: (testIndex: number) => void
  onCitedArtifact?: (sha: string) => void
  // Whether the page's selection is one of this group's steps, and that selection's row key.
  holdsSelection?: boolean
  selectionKey?: string
  children?: ReactNode
}

/** The default for every handle above, spelled once so the call sites cannot drift. */
const NO_OP = () => {}

function FlakyBadge({ className }: { className?: string }) {
  const look = statusBadgeLook("flaky")
  return (
    <Badge
      data-member-flaky
      variant={look.variant}
      className={cn("shrink-0 text-[10px] uppercase tracking-wide", look.className, className)}
    >
      {look.label}
    </Badge>
  )
}

// A cause, not a status: the outcome badge beside it still reads Failed. It takes the outcome
// badge's `ml-auto`, so the two sit together at the row's end.
function InfrastructureBadge({ cause }: { cause: string }) {
  const { t } = useTranslation()
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge
          data-member-infrastructure={cause}
          variant="outline"
          tabIndex={0}
          className="ml-auto shrink-0 text-[10px] uppercase tracking-wide"
        >
          <Unplug aria-hidden="true" />
          {t("runDetail.infrastructure.badge")}
        </Badge>
      </TooltipTrigger>
      <TooltipContent>{infrastructureCauseSentence(cause)}</TooltipContent>
    </Tooltip>
  )
}

// The outcome's message is the member's failure sentence, drawn elsewhere, so it is not repeated.
function InfrastructureLine({ cause }: { cause: string }) {
  return (
    <div
      data-member-infrastructure={cause}
      className={cn(
        "mx-2 mb-1.5 flex items-start gap-2 rounded-[2px] border border-border/60 bg-muted/10",
        "px-3 py-2 text-xs text-muted-foreground",
      )}
    >
      <Unplug className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words">{infrastructureCauseSentence(cause)}</span>
    </div>
  )
}

/** The did-not-run body: this product's note, the persisted outcome, and the runner's own line. */
function ThinMemberBody({ group }: { group: RunDetailGroup }) {
  const note = memberNote(group.member, group)
  const { failureSummary } = group.member

  return (
    <div className="mx-2 mb-1.5 rounded-[2px] border border-border/60 bg-muted/10 px-3 py-2 text-xs text-muted-foreground">
      <span data-member-note>{note}</span>
      {failureSummary ? (
        <span data-member-failure-summary className="ml-2 select-text text-foreground/70">
          {failureSummary}
        </span>
      ) : null}
    </div>
  )
}

export function MemberGroup({
  group,
  showChrome,
  verdict: lastVerdict,
  earlierAttempt = false,
  flaky,
  onCitedStep = NO_OP,
  onSelectMember = NO_OP,
  onCitedArtifact = NO_OP,
  holdsSelection = false,
  selectionKey = "",
  children,
}: MemberGroupProps) {
  const [open, setOpen] = useState(true)
  // Opened while rendering, not in an effect, so the row exists when the page reveals it. A
  // collapse of the group that holds the selection stays until the selection moves.
  const [seenSelectionKey, setSeenSelectionKey] = useState(selectionKey)
  if (selectionKey !== seenSelectionKey) {
    setSeenSelectionKey(selectionKey)
    if (holdsSelection && !open) setOpen(true)
  }
  const { member } = group
  const verdict = earlierAttempt ? undefined : lastVerdict
  const isThin = group.steps.length === 0
  // `undefined` when no outcome is recorded, so no badge grades a member nobody graded.
  const outcomeLook = member.outcome === undefined ? undefined : statusBadgeLook(member.outcome)
  // The whole-test trace; on a single-test run the header door carries it.
  const testMark = earlierAttempt
    ? undefined
    : member.marks?.find((entry) => entry.stepIndex === undefined)

  const flakiness = earlierAttempt ? undefined : flaky
  const phrase = flakiness === undefined ? undefined : flakyPhrase(flakiness)

  const body = isThin ? <ThinMemberBody group={group} /> : <ul role="group">{children}</ul>
  const cause = member.infrastructure?.cause
  const infrastructureLine = cause === undefined ? null : <InfrastructureLine cause={cause} />

  // The verdict sits above the steps it cites, so the member filter narrows both at once.
  const verdictBlock = verdict === undefined ? null : (
    <VerdictBlock
      view={verdict}
      onCitedStep={onCitedStep}
      onSelectMember={onSelectMember}
      onCitedArtifact={onCitedArtifact}
    />
  )

  // No chrome, and the member ran: the steps stand on their own directly under the tree. A
  // single-member failed run still gets its sentence — the block is what the reader came for, and
  // withholding it because there is one member would make the view conditional on suite shape.
  if (!showChrome) {
    const flakyRow = phrase === undefined ? null : (
      <li role="none" className="mx-2 mb-1.5 flex items-center gap-2 px-3 text-xs">
        <FlakyBadge />
        <span className="shrink-0 text-muted-foreground">{phrase}</span>
      </li>
    )
    const infrastructureRow = infrastructureLine === null ? null : (
      <li role="none">{infrastructureLine}</li>
    )
    if (isThin) {
      return <>{infrastructureRow}{flakyRow}<li role="none">{verdictBlock}{body}</li></>
    }
    // Wrapped in its own `role="none"` row: the parent is a `role="tree"` list, and a bare `div`
    // between its items would be a child the tree role does not admit.
    return (
      <>
        {infrastructureRow}
        {flakyRow}
        {verdictBlock === null ? null : <li role="none">{verdictBlock}</li>}
        {children}
      </>
    )
  }

  return (
    <li role="none" data-member={String(member.testIndex)}>
      <div
        className={cn(
          "@container/member mt-3 mb-1 flex flex-wrap items-center gap-2 bg-muted/30 px-3 py-1.5",
          "text-xs font-medium text-muted-foreground first:mt-0",
        )}
      >
        <button
          type="button"
          data-member-toggle
          {...(verdict === undefined ? {} : { "data-member-has-verdict": "" })}
          aria-expanded={open}
          aria-label={memberDisplayName(member)}
          onClick={() => setOpen((prev) => !prev)}
          className="shrink-0 rounded-sm p-0.5 transition-colors hover:bg-muted/60"
        >
          <ChevronRight className={cn("h-3 w-3 transition-transform", open && "rotate-90")} />
        </button>
        <span className="min-w-0 flex-1 truncate" title={memberDisplayName(member)}>
          {memberDisplayName(member)}
        </span>
        <span data-member-handle className="shrink-0 font-mono text-[10px] text-muted-foreground/70">
          {memberHandleLabel(member.testIndex)}
        </span>
        {testMark === undefined ? null : (
          <MarkGlyph scope="test" target={feedbackAddress({ testIndex: member.testIndex })} kind={testMark.kind} />
        )}
        {phrase === undefined ? null : (
          <>
            {/*
              Below 28rem the phrase takes its own line under the name. Below 20rem the badge joins
              it after the empty item breaks the line, which order alone cannot do: the name's zero
              basis never fills the first line. Both pull up by the row gap the empty line adds.
            */}
            <span
              aria-hidden="true"
              className="hidden basis-full @max-[20rem]/member:block @max-[20rem]/member:order-last"
            />
            <FlakyBadge
              className={cn(
                "@max-[20rem]/member:order-last @max-[20rem]/member:ml-6",
                "@max-[20rem]/member:-mt-2",
              )}
            />
            <span
              className={cn(
                "shrink-0 font-normal text-muted-foreground",
                "@max-[28rem]/member:order-last @max-[28rem]/member:basis-full",
                "@max-[28rem]/member:pl-6",
                "@max-[20rem]/member:basis-0 @max-[20rem]/member:grow @max-[20rem]/member:pl-0",
                "@max-[20rem]/member:-mt-2",
              )}
            >
              {phrase}
            </span>
          </>
        )}
        {cause === undefined ? null : <InfrastructureBadge cause={cause} />}
        {outcomeLook === undefined ? null : (
          <Badge
            data-member-outcome={member.outcome}
            variant={outcomeLook.variant}
            className={cn(
              "shrink-0 text-[10px] uppercase tracking-wide",
              cause === undefined && "ml-auto",
              outcomeLook.className,
            )}
          >
            {outcomeLook.label}
          </Badge>
        )}
      </div>
      {open ? infrastructureLine : null}
      {open ? verdictBlock : null}
      {open ? body : null}
    </li>
  )
}
