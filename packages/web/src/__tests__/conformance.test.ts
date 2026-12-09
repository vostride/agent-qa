import { describe, it, expect } from 'vitest'
import { buildScreenState, screenConformanceCases, type ConformanceInput } from '@vostride/agent-qa-runner'
import { readSnapshotTree } from '../tree-reader.js'

// An ai-mode JSON snapshot: a navigation and a form region, each node with its native ref.
const WEB_SNAPSHOT = [
  {
    role: 'navigation',
    name: 'Main',
    ref: 'e1',
    children: [
      { role: 'link', name: 'Home', ref: 'e2' },
      { role: 'link', name: 'About', ref: 'e3' },
      { role: 'button', name: 'Login', ref: 'e4' },
    ],
  },
  {
    role: 'region',
    name: 'Content',
    ref: 'e5',
    children: [
      { role: 'textbox', name: 'Email', ref: 'e6' },
      { role: 'textbox', name: 'Password', ref: 'e7' },
      { role: 'button', name: 'Sign In', ref: 'e8' },
    ],
  },
]

// Only these nodes get bounds; best-effort web enrichment leaves the rest boundsless.
const ENRICHED_INDICES = new Set([1, 3, 5, 7])

// Fixed timestamp so repeated builds are byte-identical (the determinism case builds
// the input twice and compares screenStateHash).
const FIXED_TIMESTAMP = 1_700_000_000_000

function makeWebInput(): ConformanceInput {
  const { nodes } = readSnapshotTree(WEB_SNAPSHOT)
  nodes.forEach((node, i) => {
    if (ENRICHED_INDICES.has(i)) {
      node.bounds = { x: i * 10, y: i * 20, width: 120, height: 32 }
    }
  })
  return {
    platform: 'web',
    nodes,
    buildInput: {
      viewport: { width: 1280, height: 720 },
      scroll: { offsetX: 0, offsetY: 240, contentWidth: 1280, contentHeight: 4000 },
      coordSpace: 'viewport',
      timestamp: FIXED_TIMESTAMP,
      url: 'https://example.com',
    },
  }
}

describe('web adapter conformance (shared cases)', () => {
  // Iterate the FULL exported case list — no cherry-picking.
  for (const conformanceCase of screenConformanceCases) {
    it(conformanceCase.name, () => {
      expect(() => conformanceCase.run(makeWebInput)).not.toThrow()
    })
  }

  it('web best-effort geometry: boundsless element is in elements[] but absent from refMap', () => {
    const input = makeWebInput()
    const { state } = buildScreenState({ platform: input.platform, nodes: input.nodes, ...input.buildInput })

    const boundsless = state.elements.find(el => el.bounds === undefined)
    expect(boundsless).toBeDefined()
    expect(state.elements).toContain(boundsless)
    expect(Object.prototype.hasOwnProperty.call(state.refMap, boundsless!.ref!)).toBe(false)

    const bounded = state.elements.find(el => el.bounds !== undefined)
    expect(bounded).toBeDefined()
    expect(state.refMap[bounded!.ref!]).toBeDefined()
    expect(state.refMap[bounded!.ref!].bounds).toEqual(bounded!.bounds)
  })
})
