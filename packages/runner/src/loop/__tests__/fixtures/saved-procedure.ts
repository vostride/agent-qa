import {
  PROCEDURE_BODY_SCHEMA_VERSION,
  asRecordId,
  asRef,
  serializeProcedureBody,
} from '@vostride/agent-qa-schema'
import type {
  ElementInfo,
  ProcedureBodyPayload,
  ProcedureGuardTarget,
  ProcedureMatch,
  ScreenState,
} from '@vostride/agent-qa-schema'
import { makeScreenState } from '@vostride/agent-qa-ctrl/testing'
import type { KnowledgeHintReader } from '../../../knowledge-hint-reader.js'
import { noCautions, servedBrief } from './served-trace.js'

export const INVOICES = 'https://billing.test/invoices'
export const PROCEDURE_ID = asRecordId('proc-open-invoice')

export function link(ref: string, name: string): ElementInfo {
  return {
    ref: asRef(ref),
    role: 'link',
    name,
    nameNormalized: 'invoice',
    bounds: { x: 10, y: 10, width: 100, height: 40 },
    center: { x: 60, y: 30 },
    state: { enabled: true, focused: false, visible: true },
    labels: {},
    attributes: {},
  }
}

export function invoiceScreen(elements: ElementInfo[]): ScreenState {
  const refMap: ScreenState['refMap'] = {}
  for (const element of elements) {
    refMap[element.ref] = { bounds: element.bounds!, center: element.center! }
  }
  return makeScreenState({ url: INVOICES, elements, refMap })
}

export const invoice947: ProcedureGuardTarget = {
  role: 'link',
  nameNormalized: 'invoice',
  name: 'Invoice 947',
}

export function openInvoiceBody(
  route = INVOICES,
  extraSteps: ProcedureBodyPayload['steps'] = [],
): ProcedureBodyPayload {
  return {
    schemaVersion: PROCEDURE_BODY_SCHEMA_VERSION,
    parameters: [],
    steps: [
      {
        instruction: 'Open invoice 947',
        action: { type: 'click', targets: { ref: invoice947 }, values: {} },
        guard: { target: invoice947, pageAnchor: { t: 'page', route } },
      },
      ...extraSteps,
    ],
    successAssertion: 'Invoice 947 is open',
  }
}

export function procedureReader(payload: ProcedureBodyPayload): KnowledgeHintReader {
  const match: ProcedureMatch = {
    id: PROCEDURE_ID,
    flowAnchor: { t: 'flow', name: 'open-invoice' },
    confidence: 0.9,
    authoringModelTier: 'full',
    parameterSchema: [],
    replayRecommendation: 'replay',
  }
  return {
    getRunBrief: () =>
      servedBrief({ tiers: { L0: '', L1: '', L2: '' }, lines: [], truncation: '', admissions: [] }),
    search: () => [],
    read: (id) => ({
      id,
      title: 'Open an invoice',
      body: serializeProcedureBody(payload),
      anchors: [{ t: 'flow', name: 'open-invoice' }],
      evidenceDigest: 'digest',
      relations: [],
    }),
    getCautions: () => noCautions(),
    getProcedure: () => match,
    emitCanaryOutcome: () => {},
  }
}
