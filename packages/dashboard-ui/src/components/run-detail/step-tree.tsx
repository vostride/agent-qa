// Inline logs attach only with one member: a log's `stepId` is an ordinal with no member handle.

import { useMemo } from "react"
import { ScrollArea } from "@/components/ui/scroll-area"
import { CheckCircle2, Circle, XCircle, Webhook } from "lucide-react"
import { cn, formatDuration } from "@/lib/utils"
import { MemberGroup } from "./member-group"
import { StepTreeItem } from "./step-tree-item"
import { AttemptsBlock } from "./attempt-switcher"
import { FailureBanner } from "./failure-banner"
import type { ExecutionLogEntry } from "@/lib/api"
import { displayStepsForGroups, type DisplayStep } from "@/lib/display-step"
import {
  attemptSummaryLine,
  type MemberFlakiness,
  type RunDetailGroup,
  type RunDetailUnitView,
} from "@/lib/run-detail-view"
import type { MemberVerdictView } from "@/lib/analysis-view"
import { hasStepId, selectedRowAttribute, type Selection } from "@/lib/selection"
import { feedbackAddress } from "@/lib/feedback-view"
import type { Playhead } from '@/lib/playhead'
import { useTranslation } from '@/i18n'

/** The step door's wiring: the page's composer, which address it is open on, and how to open it. */
export interface StepTreeFeedback {
  composerId: string
  expandedAddress?: string
  onOpenStep: (testIndex: number, stepIndex: number, opener: HTMLElement) => void
}

/** A retried unit of a run of several, drawn with its own switcher at its head. */
export interface StepTreeAttemptUnit {
  readonly unit: RunDetailUnitView
  /** Zero-based. */
  readonly selected: number
  /** The switcher's accessible name and its announcement. */
  readonly name: string
  /** Shown at the head of the block for a suite; a plain test shows none. */
  readonly suiteName?: string
  /** The selected attempt's failure sentence, drawn only below the unit's last attempt. */
  readonly failure?: string
}

interface StepTreeProps {
  feedback?: StepTreeFeedback
  /** The member-grouped projection, already narrowed by the page's member filter. */
  groups: readonly RunDetailGroup[]
  /** Whether the RUN has more than one member — not whether the filter left more than one. */
  showMemberChrome?: boolean
  // Passed through, never read here; an empty map is a green run or a first read not landed.
  analysisView?: ReadonlyMap<number, MemberVerdictView>
  // Read from every kept attempt, so a member filter or a selected attempt does not change it.
  flakyMembers?: ReadonlyMap<number, MemberFlakiness>
  // Passed through, never called here: the page owns selection and the member filter.
  onCitedStep?: (testIndex: number, stepIndex: number) => void
  onSelectMember?: (testIndex: number) => void
  onCitedArtifact?: (sha: string) => void
  selection: Selection | null
  playhead?: Playhead | null
  onSelect: (sel: Selection | null) => void
  setupHooks?: ExecutionLogEntry[]
  teardownHooks?: ExecutionLogEntry[]
  inlineLogs?: ExecutionLogEntry[]
  // The verdict, marks and feedback doors address the last attempt, so an earlier one draws none.
  earlierAttempt?: boolean
  attemptUnits?: readonly StepTreeAttemptUnit[]
  onAttemptPick?: (handle: number, attempt: number) => void
}

function isEarlier(entry: StepTreeAttemptUnit | undefined): boolean {
  return entry !== undefined && entry.selected < entry.unit.lastAttempt
}

function HookTreeItem({ log, isSelected, onSelect }: {
  log: ExecutionLogEntry
  isSelected: boolean
  onSelect: () => void
}) {
  return (
    <li role="treeitem" aria-level={1} aria-selected={isSelected} data-hook-id={log.id}>
      <button
        className={cn(
          "flex w-full items-center gap-2 py-1.5 px-3 text-left rounded-[2px] text-sm",
          "hover:bg-muted/50 transition-colors",
          isSelected && "bg-primary/10 ring-1 ring-primary/30"
        )}
        onClick={onSelect}
      >
        {log.status === 'passed' ? (
          <CheckCircle2 className="h-3 w-3 text-emerald-500 shrink-0" />
        ) : log.status === 'running' ? (
          <Circle className="h-3 w-3 text-blue-500 shrink-0" />
        ) : (
          <XCircle className="h-3 w-3 text-red-500 shrink-0" />
        )}
        <Webhook className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
        <span className="flex-1 min-w-0 text-xs truncate">{log.name}</span>
        <span className="text-[10px] text-muted-foreground shrink-0">{formatDuration(log.duration)}</span>
      </button>
    </li>
  )
}

function SectionHeading({ title }: { title: string }) {
  return (
    <div className="px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/60">
      {title}
    </div>
  )
}

function HookSection({ title, hooks, selection, onSelect }: {
  title: string
  hooks: ExecutionLogEntry[]
  selection: Selection | null
  onSelect: (sel: Selection | null) => void
}) {
  if (hooks.length === 0) return null

  return (
    <div>
      <SectionHeading title={title} />
      <div className="mx-2 mb-1.5 rounded-[2px] border border-border/70 bg-muted/15">
        <ul role="group">
          {hooks.map(hook => (
            <HookTreeItem
              key={hook.id}
              log={hook}
              isSelected={selection?.type === 'hook' && selection.hookId === hook.id}
              onSelect={() => onSelect({ type: 'hook', hookId: hook.id })}
            />
          ))}
        </ul>
      </div>
    </div>
  )
}

/** The groups paired with the numbered display steps the page and the tree both read. */
interface DisplayGroup {
  group: RunDetailGroup
  steps: DisplayStep[]
}

// A unit's members are consecutive, so a run of them becomes one item and the row order holds.
interface TreeSegment {
  unit?: StepTreeAttemptUnit
  entries: DisplayGroup[]
}

export function StepTree({
  groups,
  showMemberChrome = false,
  analysisView,
  flakyMembers,
  onCitedStep,
  onSelectMember,
  onCitedArtifact,
  selection,
  playhead,
  onSelect,
  setupHooks = [],
  teardownHooks = [],
  inlineLogs = [],
  feedback,
  earlierAttempt = false,
  attemptUnits,
  onAttemptPick,
}: StepTreeProps) {
  const { t } = useTranslation()
  const displayGroups = useMemo<DisplayGroup[]>(() => {
    const flat = displayStepsForGroups(groups)
    let cursor = 0
    return groups.map((group) => {
      const steps = flat.slice(cursor, cursor + group.steps.length)
      cursor += group.steps.length
      return { group, steps }
    })
  }, [groups, t])

  const logsByStep = useMemo(() => {
    const map = new Map<string, ExecutionLogEntry[]>()
    if (groups.length !== 1) return map
    const [only] = displayGroups
    if (!only) return map
    for (const log of inlineLogs) {
      if (!log.stepId) continue
      const stepOrder = Number(log.stepId)
      const stepAtIndex = only.steps.find((step) => step.rawStepOrder === stepOrder)
      const key = stepAtIndex?.id ?? log.stepId
      const existing = map.get(key) ?? []
      existing.push(log)
      map.set(key, existing)
    }
    return map
  }, [inlineLogs, displayGroups, groups.length])

  const segments = useMemo<TreeSegment[]>(() => {
    const unitOf = new Map<number, StepTreeAttemptUnit>()
    for (const entry of attemptUnits ?? []) {
      for (const testIndex of entry.unit.testIndexes) unitOf.set(testIndex, entry)
    }
    const out: TreeSegment[] = []
    for (const entry of displayGroups) {
      const unit = unitOf.get(entry.group.member.testIndex)
      const open = out.at(-1)
      if (unit !== undefined && open?.unit === unit) open.entries.push(entry)
      else out.push({ unit, entries: [entry] })
    }
    return out
  }, [attemptUnits, displayGroups])

  const hasAnyStep = displayGroups.some((entry) => entry.steps.length > 0)
  const selectionKey = selectedRowAttribute(selection)?.key ?? ""

  const memberGroup = ({ group, steps }: DisplayGroup, earlier: boolean) => (
    <MemberGroup
      key={group.member.testIndex}
      group={group}
      showChrome={showMemberChrome}
      verdict={analysisView?.get(group.member.testIndex)}
      earlierAttempt={earlier}
      flaky={flakyMembers?.get(group.member.testIndex)}
      onCitedStep={onCitedStep}
      onSelectMember={onSelectMember}
      onCitedArtifact={onCitedArtifact}
      holdsSelection={hasStepId(selection) && steps.some((step) => step.id === selection.stepId)}
      selectionKey={selectionKey}
    >
      {steps.map((step) => {
        const { testIndex, stepIndex } = step
        const addressed = !earlier && feedback !== undefined
          && testIndex !== undefined && stepIndex !== undefined
        return (
        <StepTreeItem
          key={step.id}
          step={step}
          onOpenFeedback={addressed ? (opener) => feedback.onOpenStep(testIndex, stepIndex, opener) : undefined}
          feedbackExpanded={addressed && feedback.expandedAddress === feedbackAddress({ testIndex, stepIndex })}
          composerId={feedback?.composerId}
          marks={earlier ? undefined : group.member.marks}
          isSelected={hasStepId(selection) && selection.stepId === step.id}
          isExpanded={true}
          selection={selection}
          playhead={playhead}
          onSelect={onSelect}
          inlineLogs={logsByStep.get(step.id) ?? []}
        />
        )
      })}
    </MemberGroup>
  )

  const attemptUnit = (entry: StepTreeAttemptUnit, entries: DisplayGroup[]) => {
    const { unit, selected } = entry
    const earlier = isEarlier(entry)
    const view = unit.attempts.find((candidate) => candidate.attempt === selected)
    return (
      <li key={`unit-${String(unit.handle)}`} role="none" data-attempt-unit={unit.handle}>
        <AttemptsBlock
          variant="tree"
          handle={unit.handle}
          attempts={unit.attempts}
          selected={selected}
          name={entry.name}
          unitName={entry.suiteName}
          onPick={(attempt) => onAttemptPick?.(unit.handle, attempt)}
          summary={view ? attemptSummaryLine(view) : undefined}
          earlierNote={earlier ? t('runDetail.attempts.earlierNote') : undefined}
        />
        {earlier && entry.failure ? <FailureBanner summary={entry.failure} /> : null}
        <ul role="group" className="ml-2 border-l border-border/70">
          {entries.map((member) => memberGroup(member, earlierAttempt || earlier))}
        </ul>
      </li>
    )
  }

  if (groups.length === 0 && !hasAnyStep) {
    if (setupHooks.length > 0 || teardownHooks.length > 0) {
      return (
        <ScrollArea className="flex-1">
          <div>
            <HookSection title={t('runDetail.steps.setup')} hooks={setupHooks} selection={selection} onSelect={onSelect} />
            <HookSection title={t('runDetail.steps.teardown')} hooks={teardownHooks} selection={selection} onSelect={onSelect} />
          </div>
        </ScrollArea>
      )
    }

    return (
      <div className="flex-1 flex items-center justify-center text-muted-foreground text-sm">
        {t('runDetail.steps.none')}
      </div>
    )
  }

  return (
    <ScrollArea className="flex-1">
      <div>
        <HookSection title={t('runDetail.steps.setup')} hooks={setupHooks} selection={selection} onSelect={onSelect} />

        <SectionHeading title={t('runDetail.steps.heading')} />
        <ul role="tree" aria-label={t('runDetail.steps.treeLabel')} className="py-1">
          {segments.flatMap(({ unit, entries }) => unit === undefined
            ? entries.map((entry) => memberGroup(entry, earlierAttempt))
            : attemptUnit(unit, entries))}
        </ul>

        <HookSection title={t('runDetail.steps.teardown')} hooks={teardownHooks} selection={selection} onSelect={onSelect} />
      </div>
    </ScrollArea>
  )
}
