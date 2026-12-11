import { describe, expect, it } from 'vitest'
import { buildSystemPrompt } from '../prompts.js'

describe('the planner prompt from its rules to its end on Android and iOS', () => {
  it.each(['android', 'ios'] as const)(
    'the %s prompt reads as its golden file',
    async (platform) => {
      const prompt = buildSystemPrompt(platform)
      const start = prompt.indexOf('Rules:\n')

      expect(start).toBeGreaterThan(-1)
      await expect(prompt.slice(start)).toMatchFileSnapshot(
        `./fixtures/${platform}-planner-rules.txt`,
      )
    },
  )
})
