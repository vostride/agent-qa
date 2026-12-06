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

describe("a test that passed after a retry reads as flaky on its row", () => {
  const unmeasured = { measuredSteps: 0, unmeasuredSteps: 0 }

  function earlier(
    testIndex: number,
    attempt: number,
    outcome: RunDetailEarlierMember["outcome"],
  ): RunDetailEarlierMember {
    return { testIndex, attempt, ...(outcome === undefined ? {} : { outcome }) }
  }

  // The tree is drawn from the last attempt's members, as the page draws it.
  function flakyTree(
    members: RunDetailMember[],
    rows: RunDetailEarlierMember[],
    extra: { earlierAttempt?: boolean; attemptUnits?: StepTreeAttemptUnit[] } = {},
  ) {
    const flaky = flakyMembers({
      members,
      earlierAttempts: { members: rows, steps: [], subActions: [] },
    })
    return mount(
      <StepTree
        groups={members.map((m) => group(m, [step(m.testIndex, 0)]))}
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

  function phraseIn(row: Element | null, text: string) {
    return [...(row?.querySelectorAll("span") ?? [])].find((el) => el.textContent === text)
  }

  it("reads as flaky after a failed attempt 1: badge, then phrase, before the outcome", () => {
    const view = flakyTree(
      [
        member(0, { name: "Login", attempts: 2, attempt: 1, outcome: "passed" }),
        member(1, { name: "Cart", attempt: 1, outcome: "passed" }),
      ],
      [earlier(0, 0, "failed"), earlier(1, 0, "passed")],
    )
    const row = rowOf(view, 0)
    const badge = row?.querySelector("[data-member-flaky]")
    const phrase = phraseIn(row, "failed in attempt 1")
    const look = statusBadgeLook("flaky")

    expect(badge?.textContent).toBe(look.label)
    for (const cls of [...(look.className ?? "").split(" "), "shrink-0", "text-[10px]"]) {
      expect(badge?.className).toContain(cls)
    }
    expect(phrase, "the phrase names the failed attempt").toBeDefined()
    const order = [...(row?.children ?? [])]
    const handle = row?.querySelector("[data-member-handle]")
    const outcome = row?.querySelector("[data-member-outcome]")
    expect(order.indexOf(handle!)).toBeLessThan(order.indexOf(badge!))
    expect(order.indexOf(badge!)).toBeLessThan(order.indexOf(phrase!))
    expect(order.indexOf(phrase!)).toBeLessThan(order.indexOf(outcome!))
    expect(phrase?.className).toContain("text-muted-foreground")
    expect(phrase?.className).toContain("shrink-0")
  })

  it("reads as flaky with several failed attempts in one phrase", () => {
    const view = flakyTree(
      [member(0, { attempts: 3, attempt: 2, outcome: "passed" }), member(1)],
      [earlier(0, 0, "failed"), earlier(0, 1, "failed")],
    )

    expect(phraseIn(rowOf(view, 0), "failed in attempts 1 and 2")).toBeDefined()
  })

  it("reads as flaky a test that healed after a failed attempt", () => {
    const view = flakyTree(
      [member(0, { attempts: 2, attempt: 1, outcome: "healed" }), member(1)],
      [earlier(0, 0, "failed")],
    )

    expect(rowOf(view, 0)?.querySelector("[data-member-flaky]")).not.toBeNull()
    expect(phraseIn(rowOf(view, 0), "failed in attempt 1")).toBeDefined()
  })

  it("reads as flaky a retried test of a run recorded before, passed after a retry", () => {
    const view = flakyTree(
      [member(0, { attempts: 2, outcome: "passed" }), member(1, { outcome: "passed" })],
      [],
    )

    expect(rowOf(view, 0)?.querySelector("[data-member-flaky]")).not.toBeNull()
    expect(phraseIn(rowOf(view, 0), "passed after a retry")).toBeDefined()
    expect(rowOf(view, 1)?.querySelector("[data-member-flaky]")).toBeNull()
  })

  it("never reads as flaky a test that passed in every attempt or failed in every attempt", () => {
    const view = flakyTree(
      [
        member(0, { attempt: 1, outcome: "passed" }),
        member(1, { attempts: 2, attempt: 1, outcome: "failed" }),
      ],
      [earlier(0, 0, "passed"), earlier(1, 0, "failed")],
    )

    expect(view.querySelector("[data-member-flaky]")).toBeNull()
    expect(view.textContent).not.toContain("failed in attempt")
    expect(view.textContent).not.toContain("passed after a retry")
  })

  it("reads as flaky on no row of a unit whose earlier attempt is selected", () => {
    const members = [
      member(0, { attempts: 2, attempt: 1, outcome: "passed", suiteId: "s" }),
      member(1, { attempt: 1, outcome: "passed", suiteId: "s" }),
      member(2, { attempts: 2, outcome: "passed" }),
    ]
    const unit: RunDetailUnitView = {
      handle: 0,
      testIndexes: [0, 1],
      attempts: [
        { attempt: 0, outcome: "failed", tokens: unmeasured },
        { attempt: 1, outcome: "passed", tokens: unmeasured },
      ],
      lastAttempt: 1,
    }
    const rows = [earlier(0, 0, "failed"), earlier(1, 0, "skipped")]
    const onEarlier = flakyTree(members, rows, {
      attemptUnits: [{ unit, selected: 0, name: "Checkout" }],
    })

    expect(rowOf(onEarlier, 0)?.querySelector("[data-member-flaky]")).toBeNull()
    expect(phraseIn(rowOf(onEarlier, 0), "failed in attempt 1")).toBeUndefined()
    const outside = rowOf(onEarlier, 2)?.querySelector("[data-member-flaky]")
    expect(outside, "a row outside the unit").not.toBeNull()
    act(() => root.unmount())
    container.remove()

    const onLast = flakyTree(members, rows, {
      attemptUnits: [{ unit, selected: 1, name: "Checkout" }],
    })
    expect(rowOf(onLast, 0)?.querySelector("[data-member-flaky]")).not.toBeNull()
  })

  it("reads as flaky on no row while the run's earlier attempt is selected", () => {
    const view = flakyTree(
      [member(0, { attempts: 2, attempt: 1, outcome: "passed" }), member(1)],
      [earlier(0, 0, "failed")],
      { earlierAttempt: true },
    )

    expect(view.querySelector("[data-member-flaky]")).toBeNull()
    expect(view.textContent).not.toContain("failed in attempt 1")
  })

  const classes = (el: Element | null | undefined) => (el?.className ?? "").split(/\s+/)

  it("reads as flaky with the phrase on its own line below 28rem of the header row", () => {
    const view = flakyTree(
      [member(0, { attempts: 2, attempt: 1, outcome: "passed" }), member(1)],
      [earlier(0, 0, "failed")],
    )
    const row = rowOf(view, 0)

    expect(classes(row)).toContain("@container/member")
    expect(classes(row)).toContain("flex-wrap")
    const phrase = phraseIn(row, "failed in attempt 1")
    expect(classes(phrase)).toContain("@max-[28rem]/member:order-last")
    expect(classes(phrase)).toContain("@max-[28rem]/member:basis-full")
    expect(classes(phrase)).toContain("@max-[28rem]/member:pl-6")
  })

  it("reads as flaky with the badge on the phrase's line below 20rem of the header row", () => {
    const view = flakyTree(
      [member(0, { attempts: 2, attempt: 1, outcome: "passed" }), member(1)],
      [earlier(0, 0, "failed")],
    )
    const row = rowOf(view, 0)
    const badge = row?.querySelector("[data-member-flaky]")
    const lineBreak = badge?.previousElementSibling

    expect(classes(badge)).toContain("@max-[20rem]/member:order-last")
    expect(classes(badge)).not.toContain("@max-[20rem]/member:basis-full")
    expect(lineBreak?.textContent).toBe("")
    for (const cls of ["hidden", "basis-full", "@max-[20rem]/member:block"]) {
      expect(classes(lineBreak)).toContain(cls)
    }
    expect(classes(lineBreak)).toContain("@max-[20rem]/member:order-last")
    expect(classes(phraseIn(row, "failed in attempt 1"))).toContain("@max-[20rem]/member:grow")
  })

  it("reads as flaky and keeps the test's whole name as its title", () => {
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
    const name = phraseIn(rowOf(view, 0), "The third member status reads OK")

    expect(rowOf(view, 0)?.querySelector("[data-member-flaky]")).not.toBeNull()
    expect(name?.getAttribute("title")).toBe("The third member status reads OK")
    expect(classes(name)).toContain("truncate")
    expect(classes(name)).toContain("flex-1")
    expect(phraseIn(rowOf(view, 1), "Cart")?.getAttribute("title")).toBe("Cart")
  })

  it("reads as flaky in the first row of the tree on a run with one test", () => {
    const view = flakyTree(
      [member(0, { attempts: 2, attempt: 1, outcome: "passed" })],
      [earlier(0, 0, "failed")],
    )
    const first = view.querySelector('[role="tree"]')?.firstElementChild

    expect(first?.getAttribute("role")).toBe("none")
    expect(first?.querySelector("[data-member-flaky]")?.textContent).toBe(
      statusBadgeLook("flaky").label,
    )
    expect(first?.textContent).toContain("failed in attempt 1")
    for (const cls of ["mx-2", "mb-1.5", "flex", "items-center", "gap-2", "px-3", "text-xs"]) {
      expect((first?.className ?? "").split(/\s+/)).toContain(cls)
    }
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

  it("ended on infrastructure: an Infrastructure badge directly before the Failed outcome", () => {
    const view = pair(ended(1, "session-unavailable"))

    const header = headerOf(view, 1)
    const badge = header.querySelector<HTMLElement>("[data-member-infrastructure]")!
    expect(badge.getAttribute("data-member-infrastructure")).toBe("session-unavailable")
    expect(badge.textContent).toBe("Infrastructure")
    expect(badge.tabIndex).toBe(0)
    expect(badge.getAttribute("data-variant")).toBe("outline")
    expect(badge.classList).toContain("shrink-0")
    expect(badge.querySelector("svg.lucide-unplug")?.getAttribute("aria-hidden")).toBe("true")
    const outcome = header.querySelector("[data-member-outcome]")!
    expect(outcome.textContent).toBe(statusBadgeLook("failed").label)
    expect(outcome.previousElementSibling).toBe(badge)
    expect(header.textContent).toContain(UNAVAILABLE)
    expect(headerOf(view, 0).querySelector("[data-member-infrastructure]")).toBeNull()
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

    const line = headerOf(view, 1).nextElementSibling!
    expect(line.getAttribute("data-member-infrastructure")).toBe("<b>quota-exceeded</b>")
    expect(line.textContent).toBe("Infrastructure ended this test (<b>quota-exceeded</b>).")
    expect(line.querySelector("b")).toBeNull()
    expect(infrastructureCauseSentence("toString")).toBe(
      "Infrastructure ended this test (toString).",
    )
  })

  it("ended on infrastructure: a run of one test shows the line first in the tree and no badge", () => {
    const view = tree([group(ended(0, "session-disconnected"), [step(0, 0)])], false)

    const marked = view.querySelectorAll("[data-member-infrastructure]")
    expect(marked).toHaveLength(1)
    const first = view.querySelector('[role="tree"]')!.firstElementChild!
    expect(first.getAttribute("role")).toBe("none")
    expect(first.firstElementChild).toBe(marked[0])
    expect(marked[0]!.textContent).toBe("Infrastructure: the browser or device session dropped.")
  })

  it("ended on infrastructure: a test with no such outcome shows neither badge nor line", () => {
    const view = pair(member(1, { name: "Cart", outcome: "failed", failureSummary: "no cart" }))

    expect(view.querySelector("[data-member-infrastructure]")).toBeNull()
    expect(view.textContent).not.toContain("Infrastructure")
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
