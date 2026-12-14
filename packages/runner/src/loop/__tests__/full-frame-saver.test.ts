import { expect, it } from 'vitest'
import {
  buildScreenState,
  createCtrlSession,
  SecretRedactor,
  SecretStore,
} from '@vostride/agent-qa-ctrl'
import {
  RUN_EVIDENCE_DOCUMENT_SCHEMA_VERSION,
  type EvidenceDocument,
} from '@vostride/agent-qa-schema'
import { fullFrameSaver } from '../evidence.js'
import type { EvidenceArtifactStorePort } from '../ports.js'
import { makeAdapter } from './loop-harness.js'

const redactor = new SecretRedactor(new SecretStore({ ACCOUNT: 'sample-account' }))
const sha = 'a'.repeat(64)
const id = `aria-state:${sha}`

const screenshotsOnly: EvidenceArtifactStorePort = {
  persistDecisionScreenshot() {
    throw new Error('Unexpected screenshot')
  },
  getBlob: () => undefined,
}

function evidenceStore() {
  const documents: EvidenceDocument[] = []
  const store: EvidenceArtifactStorePort = {
    ...screenshotsOnly,
    persistEvidenceDocument(document) {
      documents.push(document)
      return { id, sha }
    },
  }
  return { store, documents }
}

it('stores the complete tree as an aria document and returns the stored id', () => {
  const { store, documents } = evidenceStore()
  const save = fullFrameSaver(store, redactor)
  const tree = 'Orders\nReceipts'
  expect(save!({ tree })).toEqual({ id })
  expect(documents).toEqual([
    { schemaVersion: RUN_EVIDENCE_DOCUMENT_SCHEMA_VERSION, kind: 'aria', tree },
  ])
})

it('masks a declared secret before the full frame reaches the store', () => {
  const { store, documents } = evidenceStore()
  const save = fullFrameSaver(store, redactor)
  save!({ tree: 'Account sample-account' })
  expect(documents).toMatchObject([{ tree: 'Account [secret:ACCOUNT]' }])
})

it('offers no full frame saver for a screenshot-only store', () => {
  expect(fullFrameSaver(screenshotsOnly, redactor)).toBeUndefined()
})

const failingStore: EvidenceArtifactStorePort = {
  ...screenshotsOnly,
  persistEvidenceDocument() {
    throw new Error('Write failed')
  },
}

it('keeps a write error inside the saver and returns no id', () => {
  const save = fullFrameSaver(failingStore, redactor)
  expect(save!({ tree: 'Orders' })).toBeUndefined()
})

it('rejects an id for a different kind of evidence', () => {
  const { store } = evidenceStore()
  store.persistEvidenceDocument = () => ({ id: `console-evidence:${sha}`, sha })
  const save = fullFrameSaver(store, redactor)
  expect(save!({ tree: 'Orders' })).toBeUndefined()
})

it('writes nothing when a run supplies no secret redactor', () => {
  const { store, documents } = evidenceStore()
  const save = fullFrameSaver(store, undefined)
  expect(save!({ tree: 'Orders' })).toBeUndefined()
  expect(documents).toEqual([])
})

async function ordersView(store: EvidenceArtifactStorePort, height = 100, cap?: number) {
  const { state } = buildScreenState({
    platform: 'web',
    viewport: { width: 390, height },
    scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 200 },
    coordSpace: 'viewport',
    timestamp: 100,
    nodes: [
      { role: 'heading', name: 'Orders', bounds: { x: 0, y: 0, width: 80, height: 20 } },
      { role: 'button', name: 'Pay', bounds: { x: 0, y: 140, width: 60, height: 20 } },
    ],
  })
  const session = createCtrlSession(makeAdapter({ observeResults: [state] }))
  const observation = await session.observe({ secretRedactor: redactor })
  const save = fullFrameSaver(store, redactor)
  const view = session.boundedTree({ observationId: observation.id, save, cap })
  if (view.kind !== 'tree') throw new Error(view.sentence)
  return { view, observation }
}

it('names the saved full frame when the view collapses an off-screen button', async () => {
  const { store, documents } = evidenceStore()
  const { view, observation } = await ordersView(store)
  expect(view.tree.split('\n')[0]).toContain(`[full frame: ${id}]`)
  expect(view.fullFrame).toEqual({ saved: true, id })
  expect(view.collapsed).toMatchObject([{ where: 'below' }])
  expect(observation.state.tree).toContain('Pay')
  expect(documents).toEqual([
    {
      schemaVersion: RUN_EVIDENCE_DOCUMENT_SCHEMA_VERSION,
      kind: 'aria',
      tree: observation.state.tree,
    },
  ])
})

it('saves the whole tree when only the character cap cuts the view', async () => {
  const { store, documents } = evidenceStore()
  const { view, observation } = await ordersView(store, 200, 10)
  expect(view.cut?.inViewLeftOut).toBeGreaterThan(0)
  expect(view.fullFrame).toEqual({ saved: true, id })
  expect(documents).toMatchObject([{ tree: observation.state.tree }])
})

it('leaves the store untouched when the whole page fits', async () => {
  const { store, documents } = evidenceStore()
  const { view } = await ordersView(store, 200)
  expect(documents).toEqual([])
  expect(view.fullFrame).toEqual({ saved: false, why: 'nothing-left-out' })
})

it('says the full frame was not saved with a screenshot-only store', async () => {
  const { view } = await ordersView(screenshotsOnly)
  expect(view.tree.split('\n')[0]).toContain('[full frame: not saved]')
  expect(view.fullFrame).toEqual({ saved: false, why: 'no-save-function' })
})

it('returns the view with a failed save when the store throws', async () => {
  const { view } = await ordersView(failingStore)
  expect(view.fullFrame).toEqual({ saved: false, why: 'save-failed' })
  expect(view.tree.split('\n')[0]).toContain('[full frame: not saved]')
})
