// @vitest-environment jsdom
// `data-*` attributes carry raw words, not labels, because DOM cells address the built bundle.

import { act, type ReactElement, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import type {
  RunDetailEarlierMember,
  RunDetailMember,
  RunDetailStep,
  RunDetailSubAction,
} from "@vostride/agent-qa-schema"
import { asRef } from "@vostride/agent-qa-schema"

import { MemberGroup } from "@/components/run-detail/member-group"
import { StepTree, type StepTreeAttemptUnit } from "@/components/run-detail/step-tree"
import { statusBadgeLook } from "@/lib/status"
import { provenanceLabel, type MemberVerdictView } from "@/lib/analysis-view"
import { SubActionTreeItem } from "@/components/run-detail/sub-action-tree-item"
import {
  DID_NOT_RUN_LABEL,
  flakyMembers,
  groupRunDetail,
  infrastructureCauseSentence,
  memberDisplayName,
  memberHandleLabel,
  type RunDetailGroup,
  type RunDetailUnitView,
} from "@/lib/run-detail-view"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: ReactNode }) => <>{children}</>,
}))
vi.mock("@/components/ui/scroll-area", () => ({
  ScrollArea: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))

let container: HTMLDivElement
let root: Root

function mount(element: ReactElement) {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => {
    root.render(element)
  })
  return container
}

afterEach(() => {
  act(() => {
    root.unmount()
  })
  container.remove()
})

function member(testIndex: number, extra: Partial<RunDetailMember> = {}): RunDetailMember {
  return { testIndex, attempts: 1, ...extra }
}

function step(testIndex: number, stepIndex: number, extra: Partial<RunDetailStep> = {}): RunDetailStep {
  return {
    testIndex,
    stepIndex,
    stepText: `Step ${String(stepIndex)} of member ${String(testIndex)}`,
    cacheStatus: "miss",
    verifierVerdict: { pass: true, reasoning: "looks right" },
    selfHealOccurred: false,
    briefDigest: `d${String(testIndex)}${String(stepIndex)}`,
    status: "passed",
    durationMs: 1200,
    ...extra,
  }
}

function subAction(
  subActionIndex: number,
  extra: Partial<RunDetailSubAction> = {},
): RunDetailSubAction {
  return {
    testIndex: 0,
    stepIndex: 0,
    subActionIndex,
    plan: "click the primary button",
    plannedAction: { type: "click", ref: asRef("e1") },
    result: { success: true },
    screenStateHash: "abcdef0123456789".repeat(4),
    ...extra,
  }
}

function group(m: RunDetailMember, steps: RunDetailStep[], subActions: RunDetailSubAction[] = []): RunDetailGroup {
  return {
    member: m,
    steps: steps.map((s) => ({
      step: s,
      subActions: subActions.filter((a) => a.testIndex === s.testIndex && a.stepIndex === s.stepIndex),
    })),
  }
}

function tree(groups: RunDetailGroup[], showMemberChrome: boolean) {
  return mount(
    <StepTree
      groups={groups}
      showMemberChrome={showMemberChrome}
      selection={null}
      onSelect={() => {}}
    />,
  )
}

describe("the step tree groups by member", () => {
  it("renders one group per member in handle order, each named and handled", () => {
    const view = tree(
      [
        group(member(0, { name: "Login" }), [step(0, 0)]),
        group(member(1, { name: "Checkout" }), [step(1, 0)]),
      ],
      true,
    )

    const members = [...view.querySelectorAll("[data-member]")]
    expect(members.map((el) => el.getAttribute("data-member"))).toEqual(["0", "1"])

    const text = view.textContent ?? ""
    expect(text).toContain("Login")
    expect(text).toContain(memberHandleLabel(0))
    expect(text).toContain("Checkout")
    expect(text).toContain(memberHandleLabel(1))
    expect(text.indexOf("Login")).toBeLessThan(text.indexOf("Checkout"))
  })

  it("names a member the projection never named, without inventing an identity", () => {
    const view = tree([group(member(0), [step(0, 0)]), group(member(1), [step(1, 0)])], true)

    expect(view.textContent).toContain(memberDisplayName(member(0)))
    expect(view.textContent).toContain(memberDisplayName(member(1)))
  })

  it("shows no grouping chrome at all for a single-member run", () => {
    const view = tree([group(member(0, { name: "Login" }), [step(0, 0)])], false)

    expect(view.querySelector("[data-member]")).toBeNull()
    expect(view.textContent).toContain("Step 0 of member 0")
  })

})

describe("every member wears its outcome, in the navbar's one palette", () => {
  // Asserted through `statusBadgeLook`, so the navbar and member header share one palette.
  it("badges a member that PASSED, in the palette the run's own verdict badge uses", () => {
    const view = tree([group(member(0, { name: "Login", outcome: "passed" }), [step(0, 0)])], true)

    const badge = view.querySelector('[data-member-outcome="passed"]')
    expect(badge, "a passed member says so").not.toBeNull()
    expect(badge?.textContent).toBe(statusBadgeLook("passed").label)
    for (const cls of (statusBadgeLook("passed").className ?? "").split(" ")) {
      expect(badge?.className, `the navbar's own ${cls}`).toContain(cls)
    }
  })

  it("badges a member that FAILED with the same variant the header would paint", () => {
    const view = tree([group(member(1, { name: "Checkout", outcome: "failed" }), [step(1, 0)])], true)

    const badge = view.querySelector('[data-member-outcome="failed"]')
    expect(badge?.getAttribute("data-variant")).toBe(statusBadgeLook("failed").variant)
    expect(badge?.textContent).toBe(statusBadgeLook("failed").label)
  })

  it("carries the RAW outcome word on the attribute and the LABEL in the text", () => {
    const view = tree([group(member(2, { name: "Cart", outcome: "cancelled" }), [step(2, 0)])], true)

    const badge = view.querySelector("[data-member-outcome]")
    expect(badge?.getAttribute("data-member-outcome"), "raw, for the cells").toBe("cancelled")
    expect(badge?.textContent, "title-cased, for the reader").toBe(statusBadgeLook("cancelled").label)
  })

  it("renders no badge at all for a member the projection recorded no outcome for", () => {
    const view = tree([group(member(0, { name: "Login" }), [step(0, 0)])], true)

    expect(view.querySelector("[data-member-outcome]"), "no outcome is no badge").toBeNull()
  })
})

describe("a test's row says its outcome in one badge, with an icon for a flaky pass", () => {
  const unmeasured = { measuredSteps: 0, unmeasuredSteps: 0 }
  const FLAKY_ONE = "Flaky: failed in attempt 1, then passed"
  const HEALED = "Healed: a cached or recorded path failed, and agent-qa repaired it"
  const DROPPED = "Infrastructure: the browser or device session dropped."

  function earlier(
    testIndex: number,
    attempt: number,
    outcome: RunDetailEarlierMember["outcome"],
    extra: Partial<RunDetailEarlierMember> = {},
  ): RunDetailEarlierMember {
    return { testIndex, attempt, ...(outcome === undefined ? {} : { outcome }), ...extra }
  }

  // The tree is drawn from the last attempt's members, as the page draws it.
  function flakyTree(
    members: RunDetailMember[],
    rows: RunDetailEarlierMember[],
    extra: { earlierAttempt?: boolean; attemptUnits?: StepTreeAttemptUnit[] } = {},
    groups: RunDetailGroup[] = members.map((m) => group(m, [step(m.testIndex, 0)])),
  ) {
    const flaky = flakyMembers({
      members,
      earlierAttempts: { members: rows, steps: [], subActions: [] },
    })
    return mount(
      <StepTree
        groups={groups}
        showMemberChrome={members.length > 1}
        flakyMembers={flaky}
        selection={null}
        onSelect={() => {}}
        {...extra}
      />,
    )
  }

  function rowOf(view: HTMLElement, testIndex: number) {
    const row = view.querySelector(`[data-member="${String(testIndex)}"] [data-member-toggle]`)
    return row?.parentElement ?? null
  }

  function badgeOf(view: HTMLElement, testIndex: number) {
    return rowOf(view, testIndex)?.querySelector<HTMLElement>("[data-member-outcome]") ?? null
  }

  // The hint as a screen reader meets it: the hidden element after the badge, one block a sentence.
  function hintOf(view: HTMLElement, testIndex: number) {
    const hidden = rowOf(view, testIndex)?.querySelector(":scope > .sr-only")
    return [...(hidden?.children ?? [])].map((sentence) => sentence.textContent)
  }

  const classes = (el: Element | null | undefined) => (el?.className ?? "").split(/\s+/)

  it("reads PASSED with the flaky icon after a failed attempt 1, its hint naming the attempt", () => {
    const view = flakyTree(
      [
        member(0, { name: "Login", attempts: 2, attempt: 1, outcome: "passed" }),
        member(1, { name: "Cart", attempt: 1, outcome: "passed" }),
      ],
      [earlier(0, 0, "failed"), earlier(1, 0, "passed")],
    )
    const badge = badgeOf(view, 0)

    expect(badge?.textContent).toBe(statusBadgeLook("passed").label)
    expect(badge?.getAttribute("data-member-outcome")).toBe("passed")
    expect(badge?.getAttribute("data-outcome-qualifier")).toBe("flaky")
    expect(badge?.firstElementChild?.getAttribute("class")).toContain("lucide-refresh-cw")
    expect(badge?.firstElementChild?.getAttribute("aria-hidden")).toBe("true")
    expect(badge?.tabIndex).toBe(0)
    expect(hintOf(view, 0)).toEqual([FLAKY_ONE])
    expect(badgeOf(view, 1)?.textContent).toBe(statusBadgeLook("passed").label)
  })

  it("reads several failed attempts as one list of numbers in the hint's one sentence", () => {
    const view = flakyTree(
      [member(0, { attempts: 3, attempt: 2, outcome: "passed" }), member(1)],
      [earlier(0, 0, "failed"), earlier(0, 1, "failed")],
    )

    expect(hintOf(view, 0)).toEqual(["Flaky: failed in attempts 1 and 2, then passed"])
  })

  it("reads PASSED with the healed icon for a healed test, its hint the healed sentence", () => {
    const view = flakyTree(
      [member(0, { attempts: 1, attempt: 0, outcome: "healed" }), member(1)],
      [],
    )
    const badge = badgeOf(view, 0)

    expect(badge?.textContent).toBe(statusBadgeLook("passed").label)
    expect(badge?.getAttribute("data-member-outcome")).toBe("healed")
    expect(badge?.getAttribute("data-outcome-qualifier")).toBe("healed")
    expect(badge?.firstElementChild?.getAttribute("class")).toContain("lucide-shield-check")
    expect(hintOf(view, 0)).toEqual([HEALED])
  })

  it("reads a test that healed after a failed attempt with the flaky icon and both sentences", () => {
    const view = flakyTree(
      [member(0, { attempts: 2, attempt: 1, outcome: "healed" }), member(1)],
      [earlier(0, 0, "failed")],
    )

    expect(badgeOf(view, 0)?.getAttribute("data-outcome-qualifier")).toBe("flaky")
    expect(hintOf(view, 0)).toEqual([FLAKY_ONE, HEALED])
  })

  it("reads a retried test of a run that kept no earlier attempt as passed after a retry", () => {
    const view = flakyTree(
      [member(0, { attempts: 2, outcome: "passed" }), member(1, { outcome: "passed" })],
      [],
    )

    expect(badgeOf(view, 0)?.getAttribute("data-outcome-qualifier")).toBe("flaky")
    expect(hintOf(view, 0)).toEqual(["Flaky: passed after a retry"])
  })

  it("reads a test that passed or failed in every attempt as its plain outcome", () => {
    const view = flakyTree(
      [
        member(0, { attempt: 1, outcome: "passed" }),
        member(1, { attempts: 2, attempt: 1, outcome: "failed" }),
      ],
      [earlier(0, 0, "passed"), earlier(1, 0, "failed")],
    )

    expect(badgeOf(view, 0)?.textContent).toBe(statusBadgeLook("passed").label)
    expect(badgeOf(view, 0)?.hasAttribute("data-outcome-qualifier")).toBe(false)
    expect(badgeOf(view, 1)?.textContent).toBe(statusBadgeLook("failed").label)
    expect(badgeOf(view, 1)?.hasAttribute("data-outcome-qualifier")).toBe(false)
  })

  it("draws a unit's earlier attempt with that attempt's outcomes and their icons", () => {
    const members = [
      member(0, { name: "Login", attempts: 2, attempt: 1, outcome: "passed", suiteId: "s" }),
      member(1, { name: "Cart", attempt: 1, outcome: "passed", suiteId: "s" }),
      member(2, { name: "Search", attempts: 2, outcome: "passed" }),
    ]
    const outcome = { cause: "session-disconnected" as const, message: "The browser closed." }
    const rows = [
      earlier(0, 0, "failed", { infrastructure: outcome }),
      earlier(1, 0, "healed"),
    ]
    const projection = {
      runId: "run-1",
      members,
      steps: members.map((m) => step(m.testIndex, 0)),
      subActions: [],
      earlierAttempts: {
        members: rows,
        steps: [{ ...step(0, 0), attempt: 0 }, { ...step(1, 0), attempt: 0 }],
        subActions: [],
      },
      tokens: unmeasured,
      units: [{
        handle: 0,
        testIndexes: [0, 1],
        attempts: [{ attempt: 0, tokens: unmeasured }, { attempt: 1, tokens: unmeasured }],
      }],
    }
    const unit: RunDetailUnitView = {
      handle: 0,
      testIndexes: [0, 1],
      attempts: [
        { attempt: 0, outcome: "failed", tokens: unmeasured },
        { attempt: 1, outcome: "passed", tokens: unmeasured },
      ],
      lastAttempt: 1,
    }
    const onEarlier = flakyTree(
      members,
      rows,
      { attemptUnits: [{ unit, selected: 0, name: "Checkout" }] },
      groupRunDetail(projection, new Map([[0, 0]])),
    )

    expect(badgeOf(onEarlier, 0)?.textContent).toBe(statusBadgeLook("failed").label)
    expect(badgeOf(onEarlier, 0)?.getAttribute("data-outcome-qualifier")).toBe("infrastructure")
    expect(hintOf(onEarlier, 0)).toEqual([DROPPED])
    expect(badgeOf(onEarlier, 1)?.getAttribute("data-outcome-qualifier")).toBe("healed")
    expect(badgeOf(onEarlier, 2)?.getAttribute("data-outcome-qualifier"), "outside the unit")
      .toBe("flaky")
    act(() => root.unmount())
    container.remove()

    const onLast = flakyTree(
      members,
      rows,
      { attemptUnits: [{ unit, selected: 1, name: "Checkout" }] },
      groupRunDetail(projection, new Map([[0, 1]])),
    )
    expect(badgeOf(onLast, 0)?.getAttribute("data-outcome-qualifier")).toBe("flaky")
    expect(hintOf(onLast, 0)).toEqual([FLAKY_ONE])
  })

  it("reads a passed test as a plain PASSED while the run's earlier attempt is selected", () => {
    const view = flakyTree(
      [member(0, { attempts: 2, attempt: 1, outcome: "passed" }), member(1)],
      [earlier(0, 0, "failed")],
      { earlierAttempt: true },
    )

    expect(badgeOf(view, 0)?.textContent).toBe(statusBadgeLook("passed").label)
    expect(badgeOf(view, 0)?.hasAttribute("data-outcome-qualifier")).toBe(false)
  })

  it("draws the header row as one line: the name gives way and the badge keeps its size", () => {
    const view = flakyTree(
      [
        member(0, {
          name: "The third member status reads OK",
          attempts: 2,
          attempt: 1,
          outcome: "passed",
        }),
        member(1, { name: "Cart" }),
      ],
      [earlier(0, 0, "failed")],
    )
    const row = rowOf(view, 0)
    const name = [...(row?.children ?? [])].find(
      (el) => el.textContent === "The third member status reads OK",
    )
    const badge = badgeOf(view, 0)

    expect(classes(row).sort()).toEqual([
      "bg-muted/30",
      "first:mt-0",
      "flex",
      "font-medium",
      "gap-2",
      "items-center",
      "mb-1",
      "mt-3",
      "px-3",
      "py-1.5",
      "text-muted-foreground",
      "text-xs",
    ])
    expect(name?.getAttribute("title")).toBe("The third member status reads OK")
    for (const cls of ["min-w-0", "flex-1", "truncate"]) expect(classes(name)).toContain(cls)
    for (const cls of ["ml-auto", "shrink-0", "text-[10px]", "uppercase", "tracking-wide"]) {
      expect(classes(badge)).toContain(cls)
    }
  })

  it("starts the tree of a run with one test at that test's first step", () => {
    const view = flakyTree(
      [member(0, { attempts: 2, attempt: 1, outcome: "passed" })],
      [earlier(0, 0, "failed")],
    )
    const first = view.querySelector('[role="tree"]')?.firstElementChild

    expect(first?.getAttribute("role")).toBe("treeitem")
    expect(first?.textContent).toContain("Step 0 of member 0")
  })
})

describe("the toggle of a group that holds a verdict says so, collapsed or not", () => {
  function verdictFor(testIndex: number): MemberVerdictView {
    return {
      testIndex,
      sentence: 'observed (step 0): "Submit never became enabled"',
      producer: "deterministic-classifier",
      confidence: 0,
      provenance: provenanceLabel("deterministic-classifier", 0),
      citedSteps: [],
      citedArtifacts: [],
      siblings: [],
    }
  }

  // The header's verdict door falls back to this toggle when the reader collapsed the group, so
  // the marker must survive the collapse that unmounts the block itself.
  it("MEMBER-TOGGLE-HAS-VERDICT: marks only the failed member's toggle, and keeps it when collapsed", () => {
    const view = mount(
      <ul role="tree">
        <MemberGroup group={group(member(0, { name: "Login", outcome: "passed" }), [step(0, 0)])} showChrome />
        <MemberGroup
          group={group(member(1, { name: "Checkout", outcome: "failed" }), [step(1, 0)])}
          showChrome
          verdict={verdictFor(1)}
        />
      </ul>,
    )

    const toggles = [...view.querySelectorAll<HTMLElement>("[data-member-toggle]")]
    expect(toggles).toHaveLength(2)
    expect(toggles[0]!.hasAttribute("data-member-has-verdict"), "a passed member holds no verdict").toBe(false)
    expect(toggles[1]!.hasAttribute("data-member-has-verdict")).toBe(true)
    expect(view.querySelector("[data-verdict-block]"), "the open group mounts its block").not.toBeNull()

    act(() => { toggles[1]!.click() })
    expect(toggles[1]!.getAttribute("aria-expanded")).toBe("false")
    expect(view.querySelector("[data-verdict-block]"), "collapsing unmounts the block").toBeNull()
    expect(toggles[1]!.hasAttribute("data-member-has-verdict")).toBe(true)
  })
})

describe("a collapsed member opens when a new selection lands inside it", () => {
  function checkout(holdsSelection: boolean, selectionKey: string) {
    return (
      <ul role="tree">
        <MemberGroup
          group={group(member(1, { name: "Checkout", outcome: "passed" }), [step(1, 0), step(1, 1)])}
          showChrome
          holdsSelection={holdsSelection}
          selectionKey={selectionKey}
        >
          <li data-step-id="1:0" />
          <li data-step-id="1:1" />
        </MemberGroup>
      </ul>
    )
  }
  const rerender = (element: ReactElement) => act(() => { root.render(element) })
  const toggle = (view: HTMLElement) => view.querySelector<HTMLElement>("[data-member-toggle]")!

  it("a new selection inside a collapsed member opens it", () => {
    const view = mount(checkout(false, "data-step-id=0:3"))
    act(() => { toggle(view).click() })
    expect(toggle(view).getAttribute("aria-expanded")).toBe("false")
    expect(view.querySelector('[data-step-id="1:0"]')).toBeNull()

    rerender(checkout(false, "data-step-id=0:4"))
    expect(toggle(view).getAttribute("aria-expanded"), "a selection in another member leaves it collapsed").toBe("false")

    rerender(checkout(true, "data-step-id=1:0"))
    expect(toggle(view).getAttribute("aria-expanded")).toBe("true")
    expect(view.querySelector('[data-step-id="1:0"]')).not.toBeNull()
  })

  it("collapsing the member that holds the selection keeps it collapsed until the selection moves", () => {
    const view = mount(checkout(true, "data-step-id=1:0"))
    act(() => { toggle(view).click() })
    expect(toggle(view).getAttribute("aria-expanded")).toBe("false")

    rerender(checkout(true, "data-step-id=1:0"))
    expect(toggle(view).getAttribute("aria-expanded")).toBe("false")
    expect(view.querySelector('[data-step-id="1:0"]')).toBeNull()

    rerender(checkout(true, "data-sub-action-id=1:1-0"))
    expect(toggle(view).getAttribute("aria-expanded")).toBe("true")
    expect(view.querySelector('[data-step-id="1:1"]')).not.toBeNull()
  })
})

describe("a member that never ran renders honestly, never as an empty tree", () => {
  it("shows the did-not-run note BESIDE the badge, and the producer's own summary", () => {
    const view = tree(
      [
        group(
          member(1, { name: "Checkout", outcome: "skipped", failureSummary: "skipped by fail-fast" }),
          [],
        ),
      ],
      true,
    )

    expect(view.textContent).toContain(DID_NOT_RUN_LABEL())
    // Both, because the badge must not take the note from the one place the outcome word appeared.
    expect(view.querySelector('[data-member-outcome="skipped"]')).toBeTruthy()
    expect(view.querySelector("[data-member-note]")?.textContent).toBe(DID_NOT_RUN_LABEL())
    expect(view.textContent).toContain("skipped by fail-fast")
  })

  it("shows the summary's stored marker as written, with no chip", () => {
    const view = tree(
      [
        group(
          member(2, {
            name: "Checkout",
            outcome: "failed",
            failureSummary: "could not sign in with [secret:PW] at step 3",
          }),
          [],
        ),
      ],
      true,
    )

    const summary = view.querySelector("[data-member-failure-summary]")
    expect(summary?.textContent).toBe("could not sign in with [secret:PW] at step 3")
    expect(view.querySelector("[data-masked]")).toBeNull()
  })

  it("leaves the member's NAME unmasked — structural identity is not a redaction", () => {
    // A CONTROL, and the asymmetry it pins is deliberate. `testStarted.name` is published UNMASKED
    // beside `testId` as structural identity, so a name that happens to contain a marker-shaped
    // sentence is not a redaction the producer made. Sending it through the seam would claim one.
    // Without this cell, a later reader could "fix" the header the same way and be greeted by a
    // green suite.
    const named = member(3, { name: "Checkout", outcome: "failed" })
    const view = tree([group(named, [])], true)

    expect(view.textContent).toContain(memberDisplayName(named))
    expect(view.querySelector("[data-member-failure-summary]")).toBeNull()
  })

  it("still renders the note when there is no grouping chrome to hang it on", () => {
    const view = mount(
      <ul>
        <MemberGroup group={group(member(0, { outcome: "cancelled" }), [])} showChrome={false} />
      </ul>,
    )

    expect(view.textContent).toContain(DID_NOT_RUN_LABEL())
    expect(view.querySelector("[data-member]")).toBeNull()
  })
})

describe("a sub-action carries its action sentence and its result word", () => {
  it("renders the action sentence and addresses itself by ordinal", () => {
    const view = mount(
      <ul>
        <SubActionTreeItem
          sub={subAction(0)}
          stepId="0:0"
          cached={false}
          isSelected={false}
          onSelect={() => {}}
        />
      </ul>,
    )

    const item = view.querySelector('[data-sub-action="0"]')
    expect(item).toBeTruthy()
    expect(view.textContent).toContain("Clicked")
    expect(view.textContent).not.toContain("click the primary button")
    expect(item?.querySelector('[data-action-family="pointer"]')).toBeTruthy()
    expect(item?.getAttribute("data-sub-action-result")).toBe("success")
  })

  it("spells a failed sub-action's result as the raw word, not as presentation", () => {
    const view = mount(
      <ul>
        <SubActionTreeItem
          sub={subAction(2, { result: { success: false, error: "element detached" } })}
          stepId="0:0"
          cached={false}
          isSelected={false}
          onSelect={() => {}}
        />
      </ul>,
    )

    const item = view.querySelector('[data-sub-action="2"]')
    expect(item?.getAttribute("data-sub-action-result")).toBe("failure")
  })
})

describe("a test that ended on infrastructure says so", () => {
  const UNAVAILABLE = "Infrastructure: no browser or device session could be started."

  function ended(
    testIndex: number,
    cause: string,
    extra: Partial<RunDetailMember> = {},
  ): RunDetailMember {
    return member(testIndex, {
      name: `Test ${String(testIndex)}`,
      outcome: "failed",
      failureSummary: "No browser could be started for this attempt. The remote did not answer.",
      infrastructure: {
        cause: cause as "session-unavailable",
        message: "No browser could be started for this attempt. The remote did not answer.",
        remote: { name: "grid", protocol: "cdp", origin: "https://grid.example" },
      },
      ...extra,
    })
  }

  function verdictFor(testIndex: number): MemberVerdictView {
    return {
      testIndex,
      sentence: "observed (step 0): no session",
      producer: "deterministic-classifier",
      confidence: 0,
      provenance: provenanceLabel("deterministic-classifier", 0),
      citedSteps: [],
      citedArtifacts: [],
      siblings: [],
    }
  }

  function pair(second: RunDetailMember, steps: RunDetailStep[] = [step(1, 0)]) {
    return mount(
      <ul role="tree">
        <MemberGroup
          group={group(member(0, { name: "Login", outcome: "passed" }), [step(0, 0)])}
          showChrome
        />
        <MemberGroup group={group(second, steps)} showChrome verdict={verdictFor(1)} />
      </ul>,
    )
  }

  function headerOf(view: HTMLElement, testIndex: number): HTMLElement {
    const toggle = view.querySelector(`[data-member="${String(testIndex)}"] [data-member-toggle]`)
    return toggle!.parentElement!
  }

  it("ended on infrastructure: FAILED with the infrastructure icon, its hint the cause", () => {
    const view = pair(ended(1, "session-disconnected"))

    const header = headerOf(view, 1)
    const badge = header.querySelector<HTMLElement>("[data-member-outcome]")!
    expect(badge.getAttribute("data-member-outcome")).toBe("failed")
    expect(badge.textContent).toBe(statusBadgeLook("failed").label)
    expect(badge.getAttribute("data-outcome-qualifier")).toBe("infrastructure")
    expect(badge.tabIndex).toBe(0)
    expect(badge.querySelector("svg.lucide-unplug")?.getAttribute("aria-hidden")).toBe("true")
    for (const cls of ["ml-auto", "shrink-0"]) expect(badge.classList).toContain(cls)
    const hint = header.querySelector(":scope > .sr-only")
    expect([...(hint?.children ?? [])].map((sentence) => sentence.textContent)).toEqual([
      "Infrastructure: the browser or device session dropped.",
    ])
    expect(header.nextElementSibling?.getAttribute("data-member-infrastructure")).toBe(
      "session-disconnected",
    )
  })

  it("ended on infrastructure: TIMED OUT keeps its word with the infrastructure icon", () => {
    const view = pair(ended(1, "remote-refused", { outcome: "timeout" }))

    const badge = headerOf(view, 1).querySelector<HTMLElement>("[data-member-outcome]")!
    expect(badge.textContent).toBe(statusBadgeLook("timeout").label)
    expect(badge.getAttribute("data-outcome-qualifier")).toBe("infrastructure")
  })

  it("ended on infrastructure: one cause line under the header, above the verdict and the steps", () => {
    const view = pair(ended(1, "session-unavailable"))

    const header = headerOf(view, 1)
    const line = header.nextElementSibling as HTMLElement
    expect(line.getAttribute("data-member-infrastructure")).toBe("session-unavailable")
    expect(line.textContent).toBe(UNAVAILABLE)
    expect(line.nextElementSibling?.hasAttribute("data-verdict-block")).toBe(true)
    expect(line.parentElement?.querySelector(':scope > ul[role="group"]')).not.toBeNull()
    const tokens = ["items-start", "border-border/60", "bg-muted/10", "text-muted-foreground"]
    for (const token of tokens) expect(line.className).toContain(token)
    expect(line.className).not.toMatch(/red|gray|grey/)
    const icon = line.querySelector("svg")!
    expect(icon.getAttribute("aria-hidden")).toBe("true")
    expect(icon.getAttribute("class")).toContain("size-3.5")
    expect(icon.getAttribute("class")).toContain("shrink-0")
    expect(line.querySelector("span")?.className).toContain("break-words")
  })

  it("ended on infrastructure: the line does not repeat the message or name the remote", () => {
    const view = pair(ended(1, "session-unavailable"), [])

    const line = headerOf(view, 1).nextElementSibling!
    expect(line.textContent).not.toContain("The remote did not answer")
    expect(view.textContent).not.toContain("grid.example")
    expect(view.querySelectorAll("[data-member-failure-summary]")).toHaveLength(1)
  })

  it("ended on infrastructure: each cause has its own sentence", () => {
    expect(infrastructureCauseSentence("remote-refused")).toBe(
      "Infrastructure: the remote refused the session.",
    )
    expect(infrastructureCauseSentence("session-unavailable")).toBe(UNAVAILABLE)
    expect(infrastructureCauseSentence("session-disconnected")).toBe(
      "Infrastructure: the browser or device session dropped.",
    )
  })

  it("ended on infrastructure: a cause in no table reads the fallback sentence with its code", () => {
    const view = pair(ended(1, "<b>quota-exceeded</b>"))

    const header = headerOf(view, 1)
    const line = header.nextElementSibling!
    expect(line.getAttribute("data-member-infrastructure")).toBe("<b>quota-exceeded</b>")
    expect(line.textContent).toBe("Infrastructure ended this test (<b>quota-exceeded</b>).")
    expect(line.querySelector("b")).toBeNull()
    expect(header.querySelector(":scope > .sr-only")?.textContent).toBe(
      "Infrastructure ended this test (<b>quota-exceeded</b>).",
    )
    expect(infrastructureCauseSentence("toString")).toBe(
      "Infrastructure ended this test (toString).",
    )
  })

  it("ended on infrastructure: a run of one test starts its tree with the cause line", () => {
    const view = tree([group(ended(0, "session-disconnected"), [step(0, 0)])], false)

    const first = view.querySelector('[role="tree"]')!.firstElementChild!
    expect(first.getAttribute("role")).toBe("none")
    const line = first.firstElementChild!
    expect(line.getAttribute("data-member-infrastructure")).toBe("session-disconnected")
    expect(line.textContent).toBe("Infrastructure: the browser or device session dropped.")
  })

  it("ended on infrastructure: a failure with no cause reads a plain FAILED above its verdict", () => {
    const view = pair(member(1, { name: "Cart", outcome: "failed", failureSummary: "no cart" }))

    const header = headerOf(view, 1)
    const badge = header.querySelector("[data-member-outcome]")!
    expect(badge.textContent).toBe(statusBadgeLook("failed").label)
    expect(badge.hasAttribute("data-outcome-qualifier")).toBe(false)
    expect(header.nextElementSibling?.hasAttribute("data-verdict-block")).toBe(true)
  })

  it("ended on infrastructure: drawn in the selected attempt whose result carries it, else not", () => {
    const outcome = { cause: "session-disconnected" as const, message: "The browser closed." }
    const projection = {
      runId: "run-1",
      members: [member(0, { name: "Login", attempts: 2, attempt: 1, outcome: "passed" })],
      steps: [step(0, 0)],
      subActions: [],
      earlierAttempts: {
        members: [
          { testIndex: 0, attempt: 0, outcome: "failed" as const, infrastructure: outcome },
        ],
        steps: [{ ...step(0, 0), attempt: 0 }],
        subActions: [],
      },
      tokens: { measuredSteps: 0, unmeasuredSteps: 2 },
      units: [{
        handle: 0,
        testIndexes: [0],
        attempts: [
          { attempt: 0, tokens: { measuredSteps: 0, unmeasuredSteps: 1 } },
          { attempt: 1, tokens: { measuredSteps: 0, unmeasuredSteps: 1 } },
        ],
      }],
    }

    const last = tree(groupRunDetail(projection), false)
    expect(last.querySelector("[data-member-infrastructure]")).toBeNull()
    act(() => { root.unmount() })
    container.remove()

    const first = tree(groupRunDetail(projection, new Map([[0, 0]])), false)
    expect(first.querySelector("[data-member-infrastructure]")?.textContent).toBe(
      "Infrastructure: the browser or device session dropped.",
    )
  })
})
