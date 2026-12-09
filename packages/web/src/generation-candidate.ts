import { randomInt } from 'node:crypto'

// The value a page function stores as a document's generation where the native read gives none.
// Negative, so it never equals a real time origin; drawn here, so nothing the page did to its own
// clock or random source can make two documents share one. `randomInt` refuses a range of 2^48 or
// more, and this one is 2^48 - 1, so every value is a negative safe integer.
export function generationCandidate(): number {
  return -randomInt(1, 2 ** 48)
}
