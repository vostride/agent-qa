import { describe, it, expect } from 'vitest'
import { buildSystemPrompt, WEB_STATED_TARGET_PARAGRAPH } from '../prompts.js'

describe('rule #9 on the Android prompt reads points in viewport space', () => {
  const systemPrompt = buildSystemPrompt('android')

  it('rule #9 references [Viewport: WxH] header for coord space', () => {
    expect(systemPrompt).toContain('[Viewport: WxH]')
  })

  it('rule #9 no longer references image-pixel space', () => {
    expect(systemPrompt).not.toContain('image-pixel space')
  })

  it('rule #9 no longer references [Image: WxH]', () => {
    expect(systemPrompt).not.toContain('[Image: WxH]')
  })

  it('preserves worked example x=140, y=220 (from @(100,200 80x40))', () => {
    expect(systemPrompt).toContain('x=140, y=220')
  })
})

describe('rules 9 to 11 on the web prompt', () => {
  it('name a parent or sibling with a ref, or an infeasible step, and hold the web stated-target paragraph', () => {
    const prompt = buildSystemPrompt('web')
    const rules = prompt.slice(prompt.indexOf('Rules:\n'))
    const text = rules.slice(rules.indexOf('\n9. ') + 1, rules.indexOf('\n12. '))

    expect(text).toBe(
      [
        '9. An element printed without a [ref=eN] tag cannot be acted on directly: the page gives it no size or takes no pointer input on it. Never invent a ref for it. Act on a parent or sibling that has a ref, such as the visible label or box that stands for a hidden native control. If no element with a ref can do what the step asks, set stepFailed with failureKind "infeasible".',
        "10. NEVER hallucinate a ref. A ref is a typed current-screen element handle from the observation, never a CSS selector, XPath, label, or guessed description. If an element appears in the observation without [ref=eN] (e.g. `- menuitemradio \"Chinese\"` with no ref), do NOT guess a ref number. Interact with a nearby ref'd element instead. If a tool offers elementDescription, use it only as optional disambiguation; it never replaces the ref. Common no-ref cases: dropdown options, shadow DOM content, canvas elements, dynamically inserted items.",
        WEB_STATED_TARGET_PARAGRAPH,
        '11. RECOVERY RECIPE — when you need to interact with an element that has NO [ref=eN]:',
        '   Step 1: If the target has a ref but is off-screen, use scroll to bring it into view. Off-screen elements still have refs',
        '   Step 2: If no target ref exists, find a parent or sibling element that DOES have a [ref=eN] → interact with that ref instead',
        '   Step 3: If no element with a ref can do it (canvas, closed shadow roots, custom-drawn widgets), set stepFailed with failureKind "infeasible" and name the element that has no ref',
        '   Step 4: NEVER fabricate a ref like e481 — fabricated refs always fail with "element not found"',
      ].join('\n'),
    )
  })
})
