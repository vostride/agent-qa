import { describe, expect, it } from 'vitest'
import { asRef } from '@vostride/agent-qa-schema'
import { screenConformanceCases, type ConformanceInput } from '../conformance.js'
import { makeInterimNodes, type InterimFixtureKind } from '../screen-fixtures.js'

// The shared conformance spec passes against the reference builder; adapters run the same cases.

const KINDS: InterimFixtureKind[] = ['login-screen', 'mixed-geometry', 'nested']

describe('screen conformance spec — reference builder', () => {
  for (const kind of KINDS) {
    describe(`fixture: ${kind}`, () => {
      const make = (): ConformanceInput => {
        const { nodes, buildInput } = makeInterimNodes(kind)
        return { platform: 'web', nodes, buildInput }
      }

      for (const conformanceCase of screenConformanceCases) {
        it(conformanceCase.name, () => {
          expect(() => conformanceCase.run(make)).not.toThrow()
        })
      }
    })
  }
})

describe('screen conformance spec — an input with a node left without a ref', () => {
  const caseNamed = (prefix: string) => {
    const found = screenConformanceCases.find((c) => c.name.startsWith(prefix))
    if (found === undefined) throw new Error(`no conformance case starts with ${prefix}`)
    return found
  }
  const cases = [
    caseNamed('refMap geometry rule'),
    caseNamed('hierarchy: parentIndex surfaces as parentRef'),
    caseNamed('hierarchy: index links agree with ref links'),
  ]

  for (const kind of KINDS) {
    it(`the ref map case and both hierarchy cases hold for ${kind} when a node that has a parent is left without a ref`, () => {
      const make = (): ConformanceInput => {
        const { nodes, buildInput } = makeInterimNodes(kind)
        const gap = nodes.findIndex((node) => node.parentIndex !== undefined)
        const refs = nodes.map((_, i) => (i === gap ? undefined : asRef(`e${i + 1}`)))
        return { platform: 'web', nodes, buildInput: { ...buildInput, refs } }
      }

      for (const conformanceCase of cases) {
        expect(() => conformanceCase.run(make)).not.toThrow()
      }
    })
  }
})

describe('screen conformance spec — cases actually assert (negative)', () => {
  it('determinism case throws when the input generator is non-deterministic', () => {
    let counter = 0
    const nonDeterministic = (): ConformanceInput => {
      const { nodes, buildInput } = makeInterimNodes('login-screen')
      counter += 1
      // Rename the leading node each call so successive builds differ — this is exactly
      // the adapter non-determinism the case exists to catch.
      const mutated = nodes.map((node, i) =>
        i === 0 ? { ...node, name: `Sign in ${counter}` } : node,
      )
      return { platform: 'web', nodes: mutated, buildInput }
    }

    const determinismCase = screenConformanceCases.find(c => c.name.startsWith('determinism'))
    expect(determinismCase).toBeDefined()
    expect(() => determinismCase!.run(nonDeterministic)).toThrow(/determinism/)
  })
})
