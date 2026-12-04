import { describe, expect, it } from 'vitest'

import { INFRASTRUCTURE_CAUSES, InfrastructureOutcomeSchema } from '../infrastructure-outcome'

const remote = { name: 'grid', protocol: 'webdriver', origin: 'https://grid.example.com' }

describe('InfrastructureOutcomeSchema', () => {
  it.each(INFRASTRUCTURE_CAUSES)('parses %s with a message, with and without a remote', cause => {
    const bare = { cause, message: 'The browser went away.' }
    expect(InfrastructureOutcomeSchema.parse(bare)).toEqual(bare)
    const named = { ...bare, remote }
    expect(InfrastructureOutcomeSchema.parse(named)).toEqual(named)
  })

  it('refuses a cause outside the three', () => {
    const parsed = InfrastructureOutcomeSchema.safeParse({ cause: 'app-broken', message: 'm' })
    expect(parsed.success).toBe(false)
  })

  it('refuses an extra key on the outcome', () => {
    const parsed = InfrastructureOutcomeSchema.safeParse({
      cause: 'session-disconnected',
      message: 'm',
      status: 'failed',
    })
    expect(parsed.success).toBe(false)
  })

  it('refuses an extra key such as a path on the remote part', () => {
    const parsed = InfrastructureOutcomeSchema.safeParse({
      cause: 'remote-refused',
      message: 'm',
      remote: { ...remote, path: '/wd/hub' },
    })
    expect(parsed.success).toBe(false)
  })
})
