// Identity anchors are normalized first; raw selector atoms stay lexical-only.
import {
  canonicalJson,
  normalizeAnchor,
  type Anchor,
  type ElementInfo,
  type ScreenState,
} from '@vostride/agent-qa-schema'

import { QUERY_CLASS_WEIGHTS } from './retrieval/constants.js'
import { classifyQuery, type QueryClass } from './retrieval/query-class.js'

export interface RetrievalQueryInput {
  screenState?: ScreenState
  intent: string
  anchors: readonly Anchor[]
}

export interface FallbackRendering {
  anchorIndex: number
  lookupKey: string
  text: string
  reconfirmToken: string
  fallback: true
  anchorExact: false
}

export interface RetrievalQuery {
  lexicalQuery: string
  semanticText: string
  normalizedAnchors: Anchor[]
  anchorLookupKeys: string[]
  queryClass: QueryClass
  weights: (typeof QUERY_CLASS_WEIGHTS)[QueryClass]
  fallbackRenderings: FallbackRendering[]
}

type ScreenRegionElement = {
  relation: 'anchor' | 'parent' | 'child' | 'previous' | 'next' | 'screen'
  role: string
  name: string
  labels: string[]
}

const RELATION_ORDER: Record<ScreenRegionElement['relation'], number> = {
  anchor: 0,
  parent: 1,
  child: 2,
  previous: 3,
  next: 4,
  screen: 5,
}

function normalizedElementAnchor(element: ElementInfo): Extract<Anchor, { t: 'el' }> {
  return normalizeAnchor({ t: 'el', role: element.role, name: element.name }) as Extract<
    Anchor,
    { t: 'el' }
  >
}

// The `vec: none` scan's widened key; indexed callers keep `anchorLookupKey()`'s full identity.
export function widenedRoleNameKey(anchor: Anchor): string | undefined {
  const normalized = normalizeAnchor(anchor)
  if (normalized.t !== 'el') return undefined
  return canonicalJson({ name: normalized.name, role: normalized.role })
}

export function anchorLookupKey(anchor: Anchor): string {
  return canonicalJson(normalizeAnchor(anchor))
}

function rawLexicalTerms(anchor: Anchor): string[] {
  switch (anchor.t) {
    case 'page':
      return [anchor.route]
    case 'flow':
      return [anchor.name]
    case 'el':
      return [anchor.role, anchor.name]
    case 'platform':
      return [anchor.platform]
    case 'selector':
      return [anchor.literal]
    case 'error':
      return [anchor.message]
  }
}

function normalizedLexicalTerms(anchor: Anchor): string[] {
  switch (anchor.t) {
    case 'page':
      return [anchor.route]
    case 'flow':
      return [anchor.name]
    case 'el':
      return [anchor.role, anchor.name]
    case 'platform':
      return [anchor.platform]
    case 'selector':
      return [anchor.literal]
    case 'error':
      return [anchor.message]
  }
}

function semanticAnchor(anchor: Anchor): Record<string, string | number> | undefined {
  switch (anchor.t) {
    case 'page':
      return { kind: 'page', route: anchor.route }
    case 'flow':
      return { kind: 'flow', name: anchor.name }
    case 'el':
      return {
        kind: 'element',
        role: anchor.role,
        name: anchor.name,
        ...(anchor.ordinal === undefined ? {} : { ordinal: anchor.ordinal }),
      }
    case 'platform':
      return { kind: 'platform', platform: anchor.platform }
    case 'selector':
      return undefined
    case 'error':
      return { kind: 'error', message: anchor.message }
  }
}

function reconfirmToken(anchor: Anchor): string | undefined {
  switch (anchor.t) {
    case 'page':
      return anchor.route
    case 'flow':
      return anchor.name
    case 'el':
      return anchor.name
    case 'platform':
    case 'selector':
      return undefined
    case 'error':
      return anchor.message
  }
}

function normalizedLabels(element: ElementInfo): string[] {
  const values = [
    element.labels.ariaLabel,
    element.labels.placeholder,
    element.labels.title,
  ]
  return [...new Set(values.flatMap((value) => {
    if (value === undefined) return []
    const normalized = normalizeAnchor({ t: 'flow', name: value })
    return normalized.t !== 'flow' || normalized.name === '' ? [] : [normalized.name]
  }))].sort()
}

function regionElement(
  element: ElementInfo,
  relation: ScreenRegionElement['relation'],
): ScreenRegionElement {
  const normalized = normalizedElementAnchor(element)
  return {
    relation,
    role: normalized.role,
    name: normalized.name,
    labels: normalizedLabels(element),
  }
}

function matchingElementIndex(screenState: ScreenState, anchor: Anchor): number {
  const key = widenedRoleNameKey(anchor)
  if (key === undefined) return -1
  const matchingIndexes = screenState.elements.flatMap((element, index) =>
    widenedRoleNameKey(normalizedElementAnchor(element)) === key ? [index] : [],
  )
  if (matchingIndexes.length === 0) return -1

  const normalized = normalizeAnchor(anchor)
  if (normalized.t !== 'el' || normalized.ordinal === undefined) return matchingIndexes[0]!
  const ordinalIndex = Math.max(0, normalized.ordinal - 1)
  return matchingIndexes[ordinalIndex] ?? matchingIndexes[0]!
}

function renderScreenRegion(screenState: ScreenState, anchor: Anchor): string {
  const { elements } = screenState
  const anchorIndex = matchingElementIndex(screenState, anchor)
  const indexByRef = new Map<string, number>()
  elements.forEach((element, index) => {
    if (element.ref !== undefined && !indexByRef.has(element.ref)) {
      indexByRef.set(element.ref, index)
    }
  })
  const region = new Map<number, ScreenRegionElement & { screenIndex: number }>()

  // Index links first; a state recorded with ref links only reads through them.
  function parentIndexOf(element: ElementInfo): number | undefined {
    const hierarchy = element.hierarchy
    if (hierarchy?.parentIndex !== undefined) return hierarchy.parentIndex
    return hierarchy?.parentRef === undefined ? undefined : indexByRef.get(hierarchy.parentRef)
  }

  function childIndicesOf(element: ElementInfo): number[] {
    const hierarchy = element.hierarchy
    if (hierarchy?.childIndices !== undefined) return hierarchy.childIndices
    return (hierarchy?.childRefs ?? []).flatMap((ref) => {
      const index = indexByRef.get(ref)
      return index === undefined ? [] : [index]
    })
  }

  function add(index: number | undefined, relation: ScreenRegionElement['relation']): void {
    if (index === undefined || region.has(index)) return
    const element = elements[index]
    if (element === undefined) return
    region.set(index, { ...regionElement(element, relation), screenIndex: index })
  }

  const matched = anchorIndex === -1 ? undefined : elements[anchorIndex]
  if (matched === undefined) {
    for (let index = 0; index < Math.min(5, elements.length); index++) add(index, 'screen')
  } else {
    add(anchorIndex, 'anchor')
    const parentIndex = parentIndexOf(matched)
    add(parentIndex, 'parent')
    for (const child of childIndicesOf(matched)) add(child, 'child')
    add(anchorIndex - 1, 'previous')
    add(anchorIndex + 1, 'next')

    const parent = parentIndex === undefined ? undefined : elements[parentIndex]
    if (parent !== undefined) {
      for (const sibling of childIndicesOf(parent)) add(sibling, 'child')
    }
  }

  const orderedRegion = [...region.values()]
    .sort(
      (left, right) =>
        RELATION_ORDER[left.relation] - RELATION_ORDER[right.relation]
        || left.screenIndex - right.screenIndex
        || left.role.localeCompare(right.role)
        || left.name.localeCompare(right.name),
    )
    .map(({ screenIndex: _screenIndex, ...element }) => element)

  return canonicalJson({
    anchor: semanticAnchor(anchor) ?? { kind: anchor.t },
    kind: 'live-screen-region',
    platform: screenState.platform,
    region: orderedRegion,
  })
}

function buildFallbackRenderings(
  screenState: ScreenState | undefined,
  normalizedAnchors: readonly Anchor[],
  lookupKeys: readonly string[],
): FallbackRendering[] {
  if (screenState === undefined) return []

  return normalizedAnchors.flatMap((anchor, anchorIndex) => {
    const token = reconfirmToken(anchor)
    if (token === undefined || token === '') return []
    return [{
      anchorIndex,
      lookupKey: lookupKeys[anchorIndex]!,
      text: renderScreenRegion(screenState, anchor),
      reconfirmToken: token,
      fallback: true as const,
      anchorExact: false as const,
    }]
  })
}

// Fallback renderings are candidates only, used after exact and normalized anchor lookups miss.
export function buildRetrievalQuery(input: RetrievalQueryInput): RetrievalQuery {
  const normalizedAnchors = input.anchors.map((anchor) => normalizeAnchor(anchor))
  const anchorLookupKeys = normalizedAnchors.map((anchor) => canonicalJson(anchor))
  const lexicalQuery = [
    input.intent.trim(),
    ...input.anchors.flatMap(rawLexicalTerms),
    ...normalizedAnchors.flatMap(normalizedLexicalTerms),
  ]
    .filter((term) => term !== '')
    .join(' ')
  const semanticText = canonicalJson({
    anchors: normalizedAnchors.flatMap((anchor) => {
      const rendered = semanticAnchor(anchor)
      return rendered === undefined ? [] : [rendered]
    }),
    intent: input.intent.trim(),
  })
  const queryClass = classifyQuery(lexicalQuery)

  return {
    lexicalQuery,
    semanticText,
    normalizedAnchors,
    anchorLookupKeys,
    queryClass,
    weights: QUERY_CLASS_WEIGHTS[queryClass],
    fallbackRenderings: buildFallbackRenderings(
      input.screenState,
      normalizedAnchors,
      anchorLookupKeys,
    ),
  }
}
