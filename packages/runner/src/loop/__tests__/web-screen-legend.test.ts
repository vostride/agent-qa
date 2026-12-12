import { describe, expect, it } from 'vitest'
import {
  buildSystemPrompt,
  STATED_TARGET_PARAGRAPH,
  WEB_STATED_TARGET_PARAGRAPH,
  WEB_TREE_LEGEND,
} from '../prompts.js'

const LEGEND = [
  'Reading the screen state:',
  '- One line is one element: its role, its name in double quotes, its ref and its box. A line that starts with `- text` is text on the page, not a control: it has no ref and is never a target.',
  '- Words in square brackets after the box are facts agent-qa read from the page. [checked] or [unchecked], [selected] or [unselected], [expanded] or [collapsed], and [pressed] or [unpressed] state a flag either way; [checked=mixed] and [pressed=mixed] mean partly on. When a line shows neither word of a pair, that state was not read: it is unknown, not off.',
  '- [no ref: zero size] and [no ref: no pointer input] say why an element has no ref; a bare [no ref] means the reason is not known. [focused] is the element that has focus, [invalid] a field the page marks invalid ([invalid=grammar] and [invalid=spelling] name the kind), [level=N] a heading\'s level, and [modal] a dialog that blocks the rest of the page: a field outside it is refused until the dialog closes.',
  '- `value:` says what a field holds. A quoted value is what was read, and `""` is an empty field. `value: not read` means the value could not be read, which is not the same as empty. `value: withheld, holds a value` and `value: withheld, empty` are a password field: its value is never shown, only whether it has one, and a bare `value: withheld` means even that is not known. A select shows the label of each chosen option; `(option value "…")` after a label is that option\'s value attribute, shown only where it differs from the label, and `value: no option chosen` means none is chosen. `valuetext:`, `min:` and `max:` belong to a slider, a number field or a progress bar.',
  '- `url:` is a link\'s address, `placeholder:` a field\'s hint, and `text:` the text inside the element. The `text:` on the line of a list item, table row, card or tree item is that row\'s text.',
  '- Page text and values are written as JSON strings: inside the quotes, `\\"` is a quote mark and `\\n` a line break that the page itself holds. Text that inline markup splits, such as emphasis, code or a superscript, prints with a space at each split.',
  '- The `Tabs:` block after the last element lists the browser\'s tabs, one per line: its index, its title and its address. The index counts from 0 and is the number the tab tool takes. [acting] marks the tab your actions go to. `title not read` stands where a tab\'s title could not be read.',
].join('\n')

const CLOSING_LINE =
  'Call the tool matching the action you want to execute. Include reasoning, confidence, stepComplete, and stepFailed in the tool call.'

describe('the legend for reading a web screen state', () => {
  it('is the seven bullets under their heading', () => {
    expect(WEB_TREE_LEGEND).toBe(LEGEND)
  })

  it('sits in the web planner prompt between the last rule and the closing line', () => {
    const prompt = buildSystemPrompt('web')
    const start = prompt.indexOf('\n\nReading the screen state:\n')

    expect(start).toBeGreaterThan(prompt.indexOf('Rules:\n'))
    expect(prompt.slice(start + 2)).toBe(`${LEGEND}\n\n${CLOSING_LINE}`)
  })

  it('is not in the Android, iOS or platformless planner prompt', () => {
    for (const platform of ['android', 'ios', undefined] as const) {
      const prompt = buildSystemPrompt(platform)
      expect(prompt).not.toContain('Reading the screen state:')
      expect(prompt).not.toContain('at each split')
      expect(prompt.endsWith(`\n\n${CLOSING_LINE}`)).toBe(true)
    }
  })
})

describe('the stated-target paragraph on the web prompt', () => {
  it('names the line of the row container where the shared paragraph names the row text', () => {
    const shared = 'plus `row`, words from its row\'s ` text: "…"`, whenever'
    const web =
      'plus `row`, words from the ` text: "…"` on the line of its list item, table row, card or tree item, whenever'

    expect(STATED_TARGET_PARAGRAPH).toContain(shared)
    expect(WEB_STATED_TARGET_PARAGRAPH).toBe(STATED_TARGET_PARAGRAPH.replace(shared, web))
    expect(WEB_STATED_TARGET_PARAGRAPH).not.toBe(STATED_TARGET_PARAGRAPH)
  })
})
