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
