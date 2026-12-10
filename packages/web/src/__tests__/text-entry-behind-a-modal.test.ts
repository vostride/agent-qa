// A fill, a clear, a paste, a focus and a select aimed at a field that cannot take them when the
// action arrives are refused before any input, on real Chromium: what the adapter returns, every
// event the page received and every field's value.
import { afterEach, describe, expect, it } from 'vitest'
import type { ActionsFor } from '@vostride/agent-qa-ctrl/adapter'
import { readBlockedTargetMeta, readTargetScrolled } from '@vostride/agent-qa-schema'
import type { Ref } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import {
  APPEND_PAGE,
  CLIPPED_INPUT_PAGE,
  CLIPPED_SELECT_PAGE,
  FIELD_BELOW_THE_FOLD_PAGE,
  FLOATING_LABEL_PAGE,
  FORM_PAGE,
  ONE_TIME_CODE_PAGE,
  POPUP_PAGE,
  STACKED_MODALS_PAGE,
  TOAST_PAGE,
} from './fixtures/check-pages.js'
import type { EntryPage, FormPage, StackedModalsPage } from './fixtures/check-pages.js'
import { refFor } from './fixtures/scripted-loop.js'

let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

async function open(html: string): Promise<WebPlatformAdapter> {
  const created = new WebPlatformAdapter()
  try {
    await created.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })
  } catch (error) {
    throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
      cause: error,
    })
  }
  adapter = created
  await created.getPage()!.setContent(html)
  return created
}

type PageCall =
  | Exclude<keyof FormPage, '__events' | 'values' | 'offsets'>
  | Exclude<keyof StackedModalsPage, '__events' | 'values' | 'offsets'>

async function call(web: WebPlatformAdapter, name: PageCall): Promise<void> {
  await web.getPage()!.evaluate((called) => {
    (globalThis as unknown as Record<string, () => void>)[called]()
  }, name)
}

async function pageEvents(web: WebPlatformAdapter): Promise<string[]> {
  return web.getPage()!.evaluate(() => [...(globalThis as unknown as EntryPage).__events])
}

async function values(web: WebPlatformAdapter): Promise<Record<string, string>> {
  return web.getPage()!.evaluate(() => (globalThis as unknown as EntryPage).values())
}

async function offsets(web: WebPlatformAdapter): Promise<[number, number]> {
  return web.getPage()!.evaluate(() => (globalThis as unknown as EntryPage).offsets())
}

// Observes the form, then makes the change and empties the page's log: the action that follows is
// planned on the observation from before the change.
async function formAfter(change?: PageCall) {
  const web = await open(FORM_PAGE)
  const screen = await web.observe()
  const bg = refFor(screen, 'textbox', 'Background name')
  const bgsel = refFor(screen, 'combobox', 'Background colour')
  const ro = refFor(screen, 'textbox', 'Order id')
  if (change !== undefined) await call(web, change)
  await call(web, 'clearLog')
  return { web, bg, bgsel, ro, before: await values(web) }
}

type Verb = 'fill' | 'clear' | 'paste' | 'focus' | 'select'

const VERBS: Verb[] = ['fill', 'clear', 'paste', 'focus', 'select']

// The action of each verb: the select is aimed at the select behind, the others at the field.
function actionOf(verb: Verb, field: Ref, select: Ref): ActionsFor<'web'> {
  switch (verb) {
    case 'fill':
      return { type: 'fill', ref: field, text: 'typed', clearMode: 'replace', submit: false }
    case 'clear':
      return { type: 'clearText', ref: field }
    case 'paste':
      return { type: 'paste', ref: field, value: 'pasted' }
    case 'focus':
      return { type: 'focus', ref: field }
    case 'select':
      return { type: 'select', ref: select, value: 'Blue' }
  }
}

const OUTSIDE = 'the element is outside the open modal dialog'

describe('text entry and select behind an open modal dialog', () => {
  for (const verb of VERBS) {
    it(`a ${verb} aimed behind a native modal dialog opened after the observation is refused, and the page receives nothing`, async () => {
      const { web, bg, bgsel, before } = await formAfter('openTheNativeDialog')
      const ref = verb === 'select' ? bgsel : bg

      const result = await web.execute(actionOf(verb, bg, bgsel))

      expect(result.success).toBe(false)
      expect(result.error).toBe(`target-outside-modal: ref ${ref} — ${OUTSIDE}; nothing was sent`)
      expect(readBlockedTargetMeta(result)).toStrictEqual({
        reason: 'outside-modal',
        ref,
        inputSent: false,
        blocker: { role: 'dialog', name: 'Edit profile' },
      })
      expect(readTargetScrolled(result)).toBe(false)
      expect(await pageEvents(web)).toEqual([])
      expect(await values(web)).toEqual(before)
    }, 90_000)
  }

  for (const verb of VERBS) {
    it(`a ${verb} aimed behind a visible aria-modal dialog with a backdrop is refused, and the page receives nothing`, async () => {
      const { web, bg, bgsel, before } = await formAfter('openTheAriaDialog')
      const ref = verb === 'select' ? bgsel : bg

      const result = await web.execute(actionOf(verb, bg, bgsel))

      expect(result.success).toBe(false)
      expect(result.error).toBe(`target-outside-modal: ref ${ref} — ${OUTSIDE}; nothing was sent`)
      expect(readBlockedTargetMeta(result)).toStrictEqual({
        reason: 'outside-modal',
        ref,
        inputSent: false,
        blocker: { role: 'dialog', name: 'Edit profile' },
      })
      expect(readTargetScrolled(result)).toBe(false)
      expect(await pageEvents(web)).toEqual([])
      expect(await values(web)).toEqual(before)
    }, 90_000)
  }

  it('a fill on a field in the lower of two stacked native modal dialogs is refused, naming the top one', async () => {
    const web = await open(STACKED_MODALS_PAGE)
    await call(web, 'openTheFirst')
    const bg = refFor(await web.observe(), 'textbox', 'Background name')
    await call(web, 'openTheSecond')
    await call(web, 'clearLog')
    const before = await values(web)

    const result = await web.execute({
      type: 'fill',
      ref: bg,
      text: 'typed',
      clearMode: 'replace',
      submit: false,
    })

    expect(result.success).toBe(false)
    expect(readBlockedTargetMeta(result)).toStrictEqual({
      reason: 'outside-modal',
      ref: bg,
      inputSent: false,
      blocker: { role: 'dialog', name: 'Discard changes?' },
    })
    expect(await pageEvents(web)).toEqual([])
    expect(await values(web)).toEqual(before)
  }, 90_000)

  it('a fill on a field inside the open native modal dialog is sent', async () => {
    const web = await open(FORM_PAGE)
    await call(web, 'openTheNativeDialog')
    const inside = refFor(await web.observe(), 'textbox', 'Inside name')

    const result = await web.execute({
      type: 'fill',
      ref: inside,
      text: 'typed',
      clearMode: 'replace',
      submit: false,
    })

    expect(result.error).toBeUndefined()
    expect(result.success).toBe(true)
    expect((await values(web)).inside).toBe('typed')
  }, 90_000)

  it('a fill behind an aria-modal dialog that is not shown is sent', async () => {
    const { web, bg } = await formAfter()

    const result = await web.execute({
      type: 'fill',
      ref: bg,
      text: 'typed',
      clearMode: 'replace',
      submit: false,
    })

    expect(result.error).toBeUndefined()
    expect(result.success).toBe(true)
    expect((await values(web)).bg).toBe('typed')
  }, 90_000)
})

describe('fields a fill must still reach', () => {
  const FIELDS = [
    {
      what: 'a field in a popup the aria-modal dialog opened, rendered outside the dialog',
      page: POPUP_PAGE,
      name: 'Search options',
      id: 'popup',
    },
    {
      what: 'a field under a floating label that takes pointer events',
      page: FLOATING_LABEL_PAGE,
      name: 'Email address',
      id: 'email',
    },
    {
      what: 'a transparent input over styled boxes',
      page: ONE_TIME_CODE_PAGE,
      name: 'One-time code',
      id: 'code',
    },
    {
      what: 'a native input clipped to one pixel behind a custom control',
      page: CLIPPED_INPUT_PAGE,
      name: 'Hidden value',
      id: 'hidden-value',
    },
    { what: 'a field under a toast', page: TOAST_PAGE, name: 'Background name', id: 'bg' },
  ]
  for (const field of FIELDS) {
    it(`a fill on ${field.what} is sent, and the text goes to that field only`, async () => {
      const web = await open(field.page)
      const ref = refFor(await web.observe(), 'textbox', field.name)
      const before = await values(web)

      const result = await web.execute({
        type: 'fill',
        ref,
        text: 'typed',
        clearMode: 'replace',
        submit: false,
      })

      expect(result.error).toBeUndefined()
      expect(result.success).toBe(true)
      expect(await values(web)).toEqual({ ...before, [field.id]: 'typed' })
    }, 90_000)
  }

  it('a select on a native select clipped to one pixel behind a custom control is sent, and the select holds the new value', async () => {
    const web = await open(CLIPPED_SELECT_PAGE)
    const ref = refFor(await web.observe(), 'combobox', 'Colour')
    const before = await values(web)

    const result = await web.execute({ type: 'select', ref, value: 'Blue' })

    expect(result.error).toBeUndefined()
    expect(result.success).toBe(true)
    expect(await values(web)).toEqual({ ...before, colour: 'Blue' })
  }, 90_000)
})

describe('text entry and select under inert', () => {
  for (const verb of VERBS) {
    it(`a ${verb} on a field whose container was given inert after the observation is refused, and the page receives nothing`, async () => {
      const { web, bg, bgsel, before } = await formAfter('makeTheAppInert')
      const ref = verb === 'select' ? bgsel : bg

      const result = await web.execute(actionOf(verb, bg, bgsel))

      expect(result.success).toBe(false)
      expect(result.error).toBe(
        `target-inert: ref ${ref} — the element is in inert content; nothing was sent`,
      )
      expect(readBlockedTargetMeta(result)).toStrictEqual({ reason: 'inert', ref, inputSent: false })
      expect(await pageEvents(web)).toEqual([])
      expect(await values(web)).toEqual(before)
    }, 90_000)
  }
})

describe('text entry on a read-only field', () => {
  it('a fill on a read-only field is refused as read-only, and the page receives nothing', async () => {
    const { web, ro, before } = await formAfter()

    const result = await web.execute({
      type: 'fill',
      ref: ro,
      text: 'typed',
      clearMode: 'replace',
      submit: false,
    })

    expect(result.success).toBe(false)
    expect(result.error).toBe(
      `target-read-only: ref ${ro} — the field is read-only; nothing was sent`,
    )
    expect(readBlockedTargetMeta(result)).toStrictEqual({
      reason: 'read-only',
      ref: ro,
      inputSent: false,
    })
    expect(await pageEvents(web)).toEqual([])
    expect(await values(web)).toEqual(before)
  }, 90_000)

  it('a clear on a read-only field is refused as read-only, and the page receives nothing', async () => {
    const { web, ro, before } = await formAfter()

    const result = await web.execute({ type: 'clearText', ref: ro })

    expect(result.success).toBe(false)
    expect(readBlockedTargetMeta(result)).toStrictEqual({
      reason: 'read-only',
      ref: ro,
      inputSent: false,
    })
    expect(await pageEvents(web)).toEqual([])
    expect(await values(web)).toEqual(before)
  }, 90_000)

  it('a focus on a read-only field is sent', async () => {
    const { web, ro, before } = await formAfter()

    const result = await web.execute({ type: 'focus', ref: ro })

    expect(result.error).toBeUndefined()
    expect(result.success).toBe(true)
    expect(await pageEvents(web)).toEqual(['focusin ro'])
    expect(await values(web)).toEqual(before)
  }, 90_000)
})

describe('a fill in append mode', () => {
  const FIELDS = [
    { name: 'Email', id: 'email', what: 'a field its own label covers' },
    { name: 'Plain', id: 'plain', what: 'a plain input' },
    { name: 'Notes', id: 'notes', what: 'a textarea' },
    { name: 'Middle', id: 'middle', what: 'an input whose caret was left in the middle' },
  ]
  for (const field of FIELDS) {
    it(`a fill in append mode on ${field.what} appends the text, and no pointer or mouse event reaches the page`, async () => {
      const web = await open(APPEND_PAGE)
      const screen = await web.observe()
      const ref = refFor(screen, 'textbox', field.name)
      await call(web, 'clearLog')

      const result = await web.execute({
        type: 'fill',
        ref,
        text: 'XY',
        clearMode: 'append',
        submit: false,
      })

      expect(result.error).toBeUndefined()
      expect(result.success).toBe(true)
      expect((await values(web))[field.id]).toBe('abcXY')
      const pointer = (await pageEvents(web)).filter((event) => /^(pointer|mouse|click)/.test(event))
      expect(pointer).toEqual([])
    }, 90_000)
  }
})

describe('a field the check brings into view', () => {
  it('a fill on a field below the fold is sent, the field holds the text, and the result reports the scroll', async () => {
    const web = await open(FIELD_BELOW_THE_FOLD_PAGE)
    const note = refFor(await web.observe(), 'textbox', 'Note')
    const before = await offsets(web)

    const result = await web.execute({
      type: 'fill',
      ref: note,
      text: 'typed',
      clearMode: 'replace',
      submit: false,
    })

    expect(result.error).toBeUndefined()
    expect(result.success).toBe(true)
    expect(readTargetScrolled(result)).toBe(true)
    expect((await values(web)).note).toBe('typed')
    expect(await offsets(web)).not.toEqual(before)
  }, 90_000)
})
