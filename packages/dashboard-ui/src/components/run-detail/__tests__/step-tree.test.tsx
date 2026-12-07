// @vitest-environment jsdom

import { act, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { RunDetailMember, RunDetailStep } from "@vostride/agent-qa-schema"

import i18n from "@/i18n"
import { StepTree, type StepTreeAttemptUnit } from "@/components/run-detail/step-tree"
import type { RunDetailGroup, RunDetailUnitView } from "@/lib/run-detail-view"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false
}
if (!Element.prototype.releasePointerCapture) {
  Element.prototype.releasePointerCapture = () => {}
}
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {}
}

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

afterEach(async () => {
  await act(async () => {
    await i18n.changeLanguage("en")
  })
  i18n.removeResourceBundle("fr", "translation")
  act(() => {
    root.unmount()
  })
  container.remove()
})

const member: RunDetailMember = { testIndex: 0, attempts: 1 }

const unnamedStep: RunDetailStep = {
  testIndex: 0,
  stepIndex: 0,
  cacheStatus: "miss",
  verifierVerdict: { pass: true, reasoning: "looks right" },
  selfHealOccurred: false,
  briefDigest: "d00",
  status: "passed",
  durationMs: 1200,
}

const group: RunDetailGroup = {
  member,
  steps: [{ step: unnamedStep, subActions: [] }],
}

describe("a mounted step tree after a language change", () => {
  it("shows an unnamed step's label in the new language in the same row, then English again", async () => {
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => {
      root.render(<StepTree groups={[group]} selection={null} onSelect={() => {}} />)
    })
    const row = container.querySelector("[data-step-id]")
    expect(row?.textContent).toContain("Untitled step")

    i18n.addResourceBundle("fr", "translation", { "common.untitledStep": "Étape sans titre" })
    await act(async () => {
      await i18n.changeLanguage("fr")
    })
    expect(container.querySelector("[data-step-id]"), "not remounted").toBe(row)
    expect(row?.textContent).toContain("Étape sans titre")
    expect(row?.textContent).not.toContain("Untitled step")

    await act(async () => {
      await i18n.changeLanguage("en")
    })
    expect(row?.textContent).toContain("Untitled step")
  })
})

const checkout = { suiteId: "suite_checkout", suiteName: "checkout", filePath: "checkout.yaml" }

function namedStep(testIndex: number, stepIndex: number, stepText: string): RunDetailStep {
  const briefDigest = `d${testIndex}${stepIndex}`
  return { ...unnamedStep, testIndex, stepIndex, stepText, briefDigest }
}

function memberGroup(member: RunDetailMember, ...stepTexts: string[]): RunDetailGroup {
  return {
    member,
    steps: stepTexts.map((text, stepIndex) => ({
      step: namedStep(member.testIndex, stepIndex, text),
      subActions: [],
    })),
  }
}

const tokens = {
  measuredSteps: 1,
  unmeasuredSteps: 0,
  promptTokens: 100,
  completionTokens: 10,
  totalTokens: 110,
}

function unitView(handle: number, testIndexes: number[], name?: string): RunDetailUnitView {
  return {
    handle,
    ...(name === undefined ? {} : { name }),
    testIndexes,
    attempts: [
      { attempt: 0, outcome: "failed", durationMs: 41000, tokens },
      { attempt: 1, outcome: "passed", durationMs: 30000, tokens },
    ],
    lastAttempt: 1,
  }
}

// A retried suite of three, the third skipped in every attempt, then a test that was not retried.
function suiteRun(): RunDetailGroup[] {
  return [
    memberGroup({ ...checkout, testIndex: 0, name: "Login", attempts: 1, outcome: "passed" },
      "Open login", "Submit credentials"),
    memberGroup({ ...checkout, testIndex: 1, name: "Pay", attempts: 2, outcome: "passed" },
      "Pay now"),
    memberGroup({ ...checkout, testIndex: 2, name: "Refund", attempts: 1, outcome: "skipped" }),
    memberGroup({ testIndex: 3, name: "Search", attempts: 1, outcome: "passed" }, "Search shoes"),
  ]
}

function suiteUnit(extra: Partial<StepTreeAttemptUnit> = {}): StepTreeAttemptUnit {
  return {
    unit: unitView(0, [0, 1, 2], "checkout"),
    selected: 1,
    name: "checkout",
    suiteName: "checkout",
    ...extra,
  }
}

function mountTree(props: {
  groups: RunDetailGroup[]
  attemptUnits: StepTreeAttemptUnit[]
  onAttemptPick?: (handle: number, attempt: number) => void
}) {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => {
    root.render(
      <StepTree
        groups={props.groups}
        showMemberChrome
        attemptUnits={props.attemptUnits}
        onAttemptPick={props.onAttemptPick}
        selection={null}
        onSelect={() => {}}
      />,
    )
  })
  return container
}

function memberHandles(element: Element): (string | null)[] {
  return [...element.querySelectorAll("[data-member]")].map((node) =>
    node.getAttribute("data-member"),
  )
}

// What a unit's attempts block holds, in order.
function blockParts(block: Element): string[] {
  return [...block.children].map((child) =>
    child.hasAttribute("title")
      ? `name: ${child.textContent ?? ""}, title: ${child.getAttribute("title") ?? ""}`
      : child.hasAttribute("data-attempt-switcher")
        ? `picker: attempt ${child.getAttribute("data-attempt-selected") ?? ""}`
        : child.getAttribute("role") === "status"
          ? `announcement: ${child.textContent ?? ""}`
          : child.outerHTML,
  )
}

function press(target: HTMLElement, key: string) {
  act(() => {
    target.focus()
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))
  })
}

// Rows exist only while the list is open, in a portal under the body.
function pickFrom(trigger: HTMLElement, number: number) {
  press(trigger, "Enter")
  const row = document.body.querySelector<HTMLElement>(
    `[role="option"][data-attempt="${String(number)}"]`,
  )
  expect(row, `the row of attempt ${String(number)}`).not.toBeNull()
  press(row!, "Enter")
}

describe("a retried unit in the step tree", () => {
  it("draws the unit as one item holding its attempts block, then its members under a rule", () => {
    const view = mountTree({ groups: suiteRun(), attemptUnits: [suiteUnit()] })

    const units = view.querySelectorAll("[data-attempt-unit]")
    expect(units).toHaveLength(1)
    const unit = units[0]!
    expect(unit.tagName).toBe("LI")
    expect(unit.getAttribute("role")).toBe("none")
    expect(unit.getAttribute("data-attempt-unit")).toBe("0")
    expect(unit.parentElement?.getAttribute("role")).toBe("tree")

    const [block, list] = [...unit.children]
    expect(block?.hasAttribute("data-attempts-block")).toBe(true)
    expect(block?.className).toContain("mt-3 flex-nowrap border-y border-border/60 bg-muted/15")
    expect(block?.querySelector("[data-attempt-switcher]")?.getAttribute("data-attempt-switcher"))
      .toBe("0")
    expect(block?.querySelector("[data-attempt-switcher]")?.getAttribute("data-attempt-selected"))
      .toBe("2")
    expect(list?.tagName).toBe("UL")
    expect(list?.getAttribute("role")).toBe("group")
    expect(list?.className).toContain("ml-2 border-l border-border/70")
    expect(memberHandles(list!)).toEqual(["0", "1", "2"])
  })

  it("draws one unit item and one block for a tree with one retried unit and one not", () => {
    const view = mountTree({ groups: suiteRun(), attemptUnits: [suiteUnit()] })

    expect(view.querySelectorAll("[data-attempt-unit]")).toHaveLength(1)
    expect(view.querySelectorAll("[data-attempts-block]")).toHaveLength(1)
  })

  it("keeps a member skipped in every attempt inside its suite's unit", () => {
    const view = mountTree({ groups: suiteRun(), attemptUnits: [suiteUnit()] })

    const skipped = view.querySelector('[data-member="2"]')!
    expect(skipped.querySelector("[data-member-outcome]")?.getAttribute("data-member-outcome"))
      .toBe("skipped")
    expect(skipped.closest("[data-attempt-unit]")?.getAttribute("data-attempt-unit")).toBe("0")
  })

  it("draws a test that was not retried as before, with no block and no wrapper", () => {
    const view = mountTree({ groups: suiteRun(), attemptUnits: [suiteUnit()] })

    const plain = view.querySelector('[data-member="3"]')!
    expect(plain.closest("[data-attempt-unit]")).toBeNull()
    expect(plain.parentElement?.getAttribute("role")).toBe("tree")
    expect(plain.querySelector("[data-attempts-block]")).toBeNull()
  })

  it("starts a suite's block with its name, then its picker named for the unit", () => {
    const view = mountTree({ groups: suiteRun(), attemptUnits: [suiteUnit()] })

    const block = view.querySelector("[data-attempts-block]")!
    expect(blockParts(block))
      .toEqual(["name: checkout, title: checkout", "picker: attempt 2", "announcement: "])
    expect(block.firstElementChild?.className).toContain("min-w-0 truncate")
    expect(block.querySelector("[data-attempt-switcher]")?.getAttribute("aria-label"))
      .toBe("Attempts of checkout")
  })

  it("gives a plain test's block the picker alone, with the test's header row under it", () => {
    const groups = suiteRun()
    const view = mountTree({
      groups,
      attemptUnits: [{
        unit: unitView(3, [3], "Search"),
        selected: 1,
        name: "Search",
      }],
    })

    const unit = view.querySelector('[data-attempt-unit="3"]')!
    const block = unit.querySelector("[data-attempts-block]")!
    expect(blockParts(block)).toEqual(["picker: attempt 2", "announcement: "])
    const list = block.nextElementSibling!
    expect(list.getAttribute("role")).toBe("group")
    expect(list.firstElementChild?.getAttribute("data-member")).toBe("3")
  })

  it("shows the unit's failure sentence in the fail tone directly under an earlier block", () => {
    const view = mountTree({
      groups: suiteRun(),
      attemptUnits: [suiteUnit({ selected: 0, failure: "no pay button" })],
    })

    const block = view.querySelector("[data-attempts-block]")!
    expect(blockParts(block))
      .toEqual(["name: checkout, title: checkout", "picker: attempt 1", "announcement: "])
    expect(block.querySelector("[data-attempt-switcher]")?.getAttribute("data-attempt-earlier"))
      .toBe("")
    const banner = block.nextElementSibling!
    expect(banner.hasAttribute("data-failure-banner")).toBe(true)
    expect(banner.getAttribute("data-failure-banner-tone")).toBe("fail")
    expect(banner.querySelector("[data-failure-banner-text]")?.textContent).toBe("no pay button")
    expect(banner.nextElementSibling?.getAttribute("role")).toBe("group")
  })

  it("puts the members' group directly under the block of a unit on its last attempt", () => {
    const view = mountTree({
      groups: suiteRun(),
      attemptUnits: [suiteUnit({ failure: "no pay button" })],
    })

    const unit = view.querySelector('[data-attempt-unit="0"]')!
    expect([...unit.children].map((child) => child.getAttribute("role") ?? child.tagName))
      .toEqual(["DIV", "group"])
    expect(unit.firstElementChild?.hasAttribute("data-attempts-block")).toBe(true)
  })

  it("keeps the tree's rows in order, so Up and Down pass through a unit's members", () => {
    const view = mountTree({ groups: suiteRun(), attemptUnits: [suiteUnit()] })

    const rows = [...view.querySelectorAll("[data-step-id]")]
    expect(rows.map((row) => row.getAttribute("data-step-id")))
      .toEqual(["0:0", "0:1", "1:0", "3:0"])
    expect(view.querySelectorAll('[role="treeitem"]')).toHaveLength(4)
  })

  it("hands a pick to the page with the unit's handle and the zero-based attempt", () => {
    const onAttemptPick = vi.fn()
    const view = mountTree({ groups: suiteRun(), attemptUnits: [suiteUnit()], onAttemptPick })

    pickFrom(view.querySelector<HTMLElement>('[data-attempt-switcher="0"]')!, 1)

    expect(onAttemptPick).toHaveBeenCalledExactlyOnceWith(0, 0)
  })

  it("announces the attempt its unit moves to with the name of the unit", () => {
    const view = mountTree({ groups: suiteRun(), attemptUnits: [suiteUnit()] })
    const announcement = () =>
      view.querySelector('[data-attempt-unit="0"] [role="status"]')?.textContent

    expect(announcement()).toBe("")
    act(() => {
      root.render(
        <StepTree
          groups={suiteRun()}
          showMemberChrome
          attemptUnits={[suiteUnit({ selected: 0 })]}
          selection={null}
          onSelect={() => {}}
        />,
      )
    })

    expect(announcement()).toBe("Showing attempt 1 of checkout")
  })
})
