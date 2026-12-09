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

// What the session remembers of a ref it issued: what it was issued for, and how the last
// observation that listed its element saw that element.
export interface RefEntry {
  page: number
  attempt: number
  frame: string
  // Absent when the observation could not confirm the frame's document.
  generation?: number
  // The serial of the last observation that listed the element.
  observation: number
  nativeRef: string
  role: string
  name: string
  rowText?: string
  bounds?: { x: number; y: number; width: number; height: number }
}
