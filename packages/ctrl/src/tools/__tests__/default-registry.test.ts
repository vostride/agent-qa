import { describe, expect, it } from 'vitest'

describe('the default tool registry', () => {
  it('holds the built-in actions, in their order, once the registry module is loaded', async () => {
    const { ToolRegistry, defaultRegistry } = await import('../registry.js')
    const held = defaultRegistry.getAll()

    const { registerAllActions } = await import('../actions/index.js')
    const fresh = new ToolRegistry()
    registerAllActions(fresh)

    expect(fresh.getAll().length).toBeGreaterThan(0)
    expect(held).toEqual(fresh.getAll())
  })
})
