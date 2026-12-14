import { expect, it } from 'vitest'
import { SecretRedactor, SecretStore } from '@vostride/agent-qa-ctrl'
import {
  RUN_EVIDENCE_DOCUMENT_SCHEMA_VERSION,
  type EvidenceDocument,
} from '@vostride/agent-qa-schema'
import { fullFrameSaver } from '../evidence.js'
import type { EvidenceArtifactStorePort } from '../ports.js'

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

it('keeps a write error inside the saver and returns no id', () => {
  const { store } = evidenceStore()
  store.persistEvidenceDocument = () => {
    throw new Error('Write failed')
  }
  const save = fullFrameSaver(store, redactor)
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
