// What the session remembers of a ref it issued: what it was issued for, and the element as the
// last observation that listed it read it. `name` and `rowText` are those of the reading made
// without the page's facts, the one a re-capture makes, kept for the binding check alone;
// `shownRowText` is the row as the observation showed it, which a refusal reports.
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
  shownRowText?: string
}
