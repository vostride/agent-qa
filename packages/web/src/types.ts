// Holds Playwright's native ref, not a list index, so a moved row is followed, not substituted.
export type RefMap = Record<string, {
  nativeRef: string
  role: string
  name: string
  rowText?: string
  // The frame key of its node, from the snapshot's nesting; the main frame's is empty.
  frame: string
  bounds?: { x: number; y: number; width: number; height: number }
}>
