import { describe, expect, it } from 'vitest'
import { generationCandidate } from '../generation-candidate.js'

describe('the generation candidate', () => {
  it('is a negative safe integer', () => {
    const candidate = generationCandidate()

    expect(candidate).toBeLessThan(0)
    expect(Number.isSafeInteger(candidate)).toBe(true)
  })

  it('differs between two calls', () => {
    expect(generationCandidate()).not.toBe(generationCandidate())
  })
})
