// Framework-free: each case throws a plain Error, so the `./testing` entry needs no test framework.

import {
  asRef,
  normalizeAccessibleName,
  screenStateHash,
  type ElementInfo,
  type Platform,
  type Ref,
} from '@vostride/agent-qa-schema'
import { buildScreenState, type BuildScreenStateInput, type InterimNode } from '../screen-builder.js'

/**
 * A single platform's observed input for the shared spec. `buildInput` is the builder
 * input minus the parts the case controls (`nodes` and `platform`).
 */
export interface ConformanceInput {
  platform: Platform
  nodes: InterimNode[]
  buildInput: Omit<BuildScreenStateInput, 'nodes' | 'platform'>
}

/**
 * One executable contract assertion. `run` receives a factory so cases that need
 * independent builds (e.g. the determinism check) can materialize the input twice.
 * Violations throw a plain Error — no assertion library.
 */
export interface ScreenConformanceCase {
  name: string
  run(make: () => ConformanceInput): void
}

function toBuildInput(input: ConformanceInput): BuildScreenStateInput {
  return { platform: input.platform, nodes: input.nodes, ...input.buildInput }
}

function refsFor(input: ConformanceInput): Ref[] {
  return input.nodes.map((_, i) => asRef(`e${i + 1}`))
}

// The refs the input hands the builder, else the builder's own e1..eN.
function givenRefs(input: ConformanceInput): (Ref | undefined)[] {
  return input.buildInput.refs ? [...input.buildInput.refs] : refsFor(input)
}

// An element by its ref, or by its place when it has none.
function nameOf(element: ElementInfo | undefined, index: number): string {
  return element?.ref ?? `the element at ${index}`
}

// Runs a check on the input as made, then once for each node in turn left without a ref, the
// others keeping the refs the input gives.
function withEachRefLeftOut(
  make: () => ConformanceInput,
  check: (input: ConformanceInput) => void,
): void {
  check(make())
  const count = make().nodes.length
  for (let gap = 0; gap < count; gap++) {
    const input = make()
    const refs = givenRefs(input).map((ref, i) => (i === gap ? undefined : ref))
    check({ ...input, buildInput: { ...input.buildInput, refs } })
  }
}

const OPTIONAL_STATE_KEYS = [
  'selected',
  'checked',
  'editable',
  'clickable',
  'expanded',
  'pressed',
  'checkedMixed',
  'pressedMixed',
] as const

export const screenConformanceCases: ScreenConformanceCase[] = [
  {
    name: 'determinism: identical input yields screenStateHash-equal states',
    run(make) {
      const a = buildScreenState(toBuildInput(make())).state
      const b = buildScreenState(toBuildInput(make())).state
      if (screenStateHash(a) !== screenStateHash(b)) {
        throw new Error('determinism violated: screenStateHash differs for identical input')
      }
    },
  },
  {
    name: 'ref-mint order: refs are e1..eN in document order',
    run(make) {
      const input = make()
      const { state } = buildScreenState(toBuildInput(input))
      const expected = refsFor(input)
      const actual = state.elements.map(e => e.ref)
      if (actual.length !== expected.length) {
        throw new Error(`ref count mismatch: got ${actual.length}, expected ${expected.length}`)
      }
      for (let i = 0; i < expected.length; i++) {
        if (actual[i] !== expected[i]) {
          throw new Error(`ref order violated at index ${i}: ${actual[i]} !== ${expected[i]}`)
        }
      }
    },
  },
  {
    name: 'refMap geometry rule: entries carry bounds+center; boundsless nodes have no entry',
    run(make) {
      withEachRefLeftOut(make, (input) => {
        const { state } = buildScreenState(toBuildInput(input))
        for (const [ref, entry] of Object.entries(state.refMap)) {
          if (entry.bounds === undefined || entry.center === undefined) {
            throw new Error(`refMap entry ${ref} missing bounds or center`)
          }
        }
        const refs = new Set<string>()
        for (const element of state.elements) {
          // An element with no ref has no entry: every entry is checked against an element's ref.
          if (element.ref === undefined) continue
          refs.add(element.ref)
          const hasEntry = Object.prototype.hasOwnProperty.call(state.refMap, element.ref)
          if (element.bounds === undefined && hasEntry) {
            throw new Error(`boundsless element ${element.ref} must have no refMap entry`)
          }
          if (element.bounds !== undefined && !hasEntry) {
            throw new Error(`bounded element ${element.ref} missing its refMap entry`)
          }
        }
        for (const ref of Object.keys(state.refMap)) {
          if (!refs.has(ref)) throw new Error(`refMap entry ${ref} names no element`)
        }
      })
    },
  },
  {
    // A ref link is written only where both ends have a ref.
    name: 'hierarchy: parentIndex surfaces as parentRef; childRefs invert consistently',
    run(make) {
      withEachRefLeftOut(make, (input) => {
        const { state } = buildScreenState(toBuildInput(input))
        const refs = givenRefs(input)
        input.nodes.forEach((node, i) => {
          const element = state.elements[i]
          const name = nameOf(element, i)
          const pi = node.parentIndex
          const expectedParent =
            refs[i] !== undefined && pi !== undefined && pi >= 0 && pi < input.nodes.length
              ? refs[pi]
              : undefined
          if (element.hierarchy?.parentRef !== expectedParent) {
            throw new Error(
              `parentRef mismatch for ${name}: got ${String(element.hierarchy?.parentRef)}, expected ${String(expectedParent)}`,
            )
          }
          const expectedChildren = refs[i] === undefined
            ? []
            : input.nodes
              .map((n, j) => (n.parentIndex === i ? refs[j] : undefined))
              .filter((r): r is Ref => r !== undefined)
          const actualChildren = element.hierarchy?.childRefs ?? []
          if (actualChildren.length !== expectedChildren.length) {
            throw new Error(`childRefs count mismatch for ${name}`)
          }
          for (const child of expectedChildren) {
            if (!actualChildren.includes(child)) {
              throw new Error(`childRefs for ${name} missing ${child}`)
            }
          }
        })
      })
    },
  },
  {
    // Compared wherever the builder writes a ref link: where both ends have a ref.
    name: 'hierarchy: index links agree with ref links',
    run(make) {
      withEachRefLeftOut(make, (input) => {
        const { elements } = buildScreenState(toBuildInput(input)).state
        elements.forEach((element, i) => {
          const name = nameOf(element, i)
          const parentIndex = element.hierarchy?.parentIndex
          const parent = parentIndex === undefined ? undefined : elements[parentIndex]
          if (parentIndex !== undefined && parent === undefined) {
            throw new Error(`parentIndex ${parentIndex} of ${name} is outside elements[]`)
          }
          const parentByIndex = element.ref === undefined ? undefined : parent?.ref
          if (parentByIndex !== element.hierarchy?.parentRef) {
            throw new Error(
              `parent of ${name}: index link reaches ${String(parentByIndex)}, ref link is ${String(element.hierarchy?.parentRef)}`,
            )
          }
          const childIndices = element.hierarchy?.childIndices ?? []
          const children = childIndices.map((index) => elements[index])
          if (children.some((child) => child === undefined)) {
            throw new Error(`a child index of ${name} is outside elements[]`)
          }
          const byIndex = element.ref === undefined
            ? ''
            : children.map((child) => child.ref).filter((ref) => ref !== undefined).join(',')
          const byRef = (element.hierarchy?.childRefs ?? []).join(',')
          if (byIndex !== byRef) {
            throw new Error(
              `children of ${name}: index links reach [${byIndex}], ref links are [${byRef}]`,
            )
          }
        })
      })
    },
  },
  {
    name: 'state derivations: defaults applied; no optional state keys fabricated',
    run(make) {
      const input = make()
      const { state } = buildScreenState(toBuildInput(input))
      input.nodes.forEach((node, i) => {
        const derived = state.elements[i].state
        const signals = node.state ?? {}
        if (derived.enabled !== (signals.enabled ?? true)) {
          throw new Error(`enabled default wrong for e${i + 1}`)
        }
        if (derived.focused !== (signals.focused ?? false)) {
          throw new Error(`focused default wrong for e${i + 1}`)
        }
        if (derived.visible !== (signals.visible ?? true)) {
          throw new Error(`visible default wrong for e${i + 1}`)
        }
        for (const key of OPTIONAL_STATE_KEYS) {
          const hadSignal = signals[key] !== undefined
          const hasKey = Object.prototype.hasOwnProperty.call(derived, key)
          if (!hadSignal && hasKey) {
            throw new Error(`fabricated optional state '${key}' on e${i + 1}`)
          }
        }
      })
    },
  },
  {
    name: 'name identity: nameNormalized equals normalizeAccessibleName(name)',
    run(make) {
      const input = make()
      const { state } = buildScreenState(toBuildInput(input))
      input.nodes.forEach((node, i) => {
        const expected = normalizeAccessibleName(node.name ?? '')
        if (state.elements[i].nameNormalized !== expected) {
          throw new Error(
            `nameNormalized mismatch on e${i + 1}: '${state.elements[i].nameNormalized}' !== '${expected}'`,
          )
        }
      })
    },
  },
  {
    // Exact on web, best-effort on mobile; the builder passes scroll through unchanged.
    name: 'scroll passthrough: metadata.scroll equals buildInput.scroll',
    run(make) {
      const input = make()
      const { state } = buildScreenState(toBuildInput(input))
      const got = state.metadata.scroll
      const want = input.buildInput.scroll
      if (
        got.offsetX !== want.offsetX ||
        got.offsetY !== want.offsetY ||
        got.contentWidth !== want.contentWidth ||
        got.contentHeight !== want.contentHeight
      ) {
        throw new Error(
          `scroll passthrough violated: ${JSON.stringify(got)} !== ${JSON.stringify(want)}`,
        )
      }
    },
  },
]
