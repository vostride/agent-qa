export type NoInputProperty = 'checked' | 'selected' | 'expanded' | 'pressed' | 'value'

const NO_INPUT_PROPERTIES: ReadonlySet<string> = new Set<NoInputProperty>([
  'checked',
  'selected',
  'expanded',
  'pressed',
  'value',
])

// A skipped action's block, keyed `idempotentNoop`: the state it found and the property it read
// that state from. `inputSent: false` marks the current shape.
export interface IdempotentNoopMeta {
  currentState: string
  property?: NoInputProperty
  inputSent?: false
}

// Also reads the older blocks, with no property or with no `inputSent`.
export function readIdempotentNoopMeta(
  result?: { metadata?: Record<string, unknown> },
): IdempotentNoopMeta | undefined {
  const raw = result?.metadata?.['idempotentNoop']
  if (raw && typeof raw === 'object' && 'currentState' in raw) {
    const { currentState, property, inputSent } = raw as Record<string, unknown>
    if (typeof currentState !== 'string') return undefined
    if (inputSent !== undefined && inputSent !== false) return undefined
    const read: IdempotentNoopMeta = { currentState }
    if (typeof property === 'string' && NO_INPUT_PROPERTIES.has(property)) {
      read.property = property as NoInputProperty
    }
    if (inputSent === false) read.inputSent = inputSent
    return read
  }
  return undefined
}

// A skipped action sent no input and did not fail, whichever shape recorded it.
export function actionDidNotFail(result?: {
  success?: boolean
  metadata?: Record<string, unknown>
}): boolean {
  return result?.success === true || readIdempotentNoopMeta(result)?.inputSent === false
}
