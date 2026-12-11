import { describe, expect, it } from 'vitest'
import { screenIdentityHash, type ObservedNode, type ScreenState } from '@vostride/agent-qa-schema'
import { maskObservedTree, maskObservedValues } from '../mask-observation.js'
import { buildScreenState, renderStateTree } from '../screen-builder.js'
import { SecretRedactor, SecretStore } from '../secrets.js'
import { makeScreenState } from '../testing/screen-fixtures.js'

const redactor = new SecretRedactor(new SecretStore({ TOKEN: 's3cret' }))
const pinRedactor = new SecretRedactor(new SecretStore({ PIN: '482193' }))

function stateWith(element: Partial<ScreenState['elements'][number]>): ScreenState {
  const base = makeScreenState()
  return { ...base, elements: [{ ...base.elements[0], ...element }, base.elements[1]] }
}

describe('maskObservedValues', () => {
  it('masks a declared secret inside an element value with the redactor marker', () => {
    const masked = maskObservedValues(stateWith({ value: 'key s3cret here' }), redactor)
    expect(masked.elements[0].value).toBe('key [secret:TOKEN] here')
  })

  it('masks each chosen option label and value attribute, and attributes.valuetext', () => {
    const masked = maskObservedValues(
      stateWith({
        selectedOptions: [
          { label: 's3cret', value: 'plain' },
          { label: 'plain', value: 'opt-s3cret' },
        ],
        attributes: { valuetext: 'at s3cret', valuenow: '5' },
      }),
      redactor,
    )
    expect(masked.elements[0].selectedOptions).toEqual([
      { label: '[secret:TOKEN]', value: 'plain' },
      { label: 'plain', value: 'opt-[secret:TOKEN]' },
    ])
    expect(masked.elements[0].attributes).toEqual({ valuetext: 'at [secret:TOKEN]', valuenow: '5' })
  })

  it('masks a number field whose value holds a secret in its value and its valuenow, and keeps its limits', () => {
    const masked = maskObservedValues(
      stateWith({
        role: 'spinbutton',
        value: '482193',
        attributes: { valuenow: '482193', valuemin: '0', valuemax: '999999', tag: 'input' },
      }),
      pinRedactor,
    )
    expect(masked.elements[0].value).toBe('[secret:PIN]')
    expect(masked.elements[0].attributes).toEqual({
      valuenow: '[secret:PIN]',
      valuemin: '0',
      valuemax: '999999',
      tag: 'input',
    })
  })

  it('masks an aria-valuenow that holds a secret beside its valuetext, and keeps its limits', () => {
    const masked = maskObservedValues(
      stateWith({
        role: 'slider',
        value: '482193',
        attributes: {
          valuenow: '482193',
          valuetext: 'PIN 482193',
          valuemin: '1',
          valuemax: '999999',
        },
      }),
      pinRedactor,
    )
    expect(masked.elements[0].value).toBe('[secret:PIN]')
    expect(masked.elements[0].attributes).toEqual({
      valuenow: '[secret:PIN]',
      valuetext: 'PIN [secret:PIN]',
      valuemin: '1',
      valuemax: '999999',
    })
  })

  it('masks a valuenow that is the only value an element holds, and leaves one with no secret as it was', () => {
    const masked = maskObservedValues(
      stateWith({ role: 'slider', attributes: { valuenow: '482193', valuemax: '999999' } }),
      pinRedactor,
    )
    expect(masked.elements[0].attributes).toEqual({
      valuenow: '[secret:PIN]',
      valuemax: '999999',
    })
    const plain = stateWith({ role: 'slider', attributes: { valuenow: '42', valuemax: '100' } })
    expect(maskObservedValues(plain, pinRedactor)).toEqual(plain)
  })

  it('leaves every name as it was, with the folded text, the labels, the bounds and the state', () => {
    const state = stateWith({
      name: 's3cret field',
      nameNormalized: 's3cret field',
      value: 's3cret',
      text: 'folded s3cret',
      labels: { placeholder: 's3cret' },
      state: { enabled: true, focused: true, visible: true, checked: true },
    })
    const withTree = { ...state, tree: `${state.tree}\n- text "s3cret"` }
    const masked = maskObservedValues(withTree, redactor)
    const [before] = withTree.elements
    const [after] = masked.elements
    expect(after.value).toBe('[secret:TOKEN]')
    expect(after.name).toBe(before.name)
    expect(after.nameNormalized).toBe(before.nameNormalized)
    expect(after.text).toBe(before.text)
    expect(after.labels).toBe(before.labels)
    expect(after.bounds).toBe(before.bounds)
    expect(after.state).toBe(before.state)
    expect(masked.tree).toBe(renderStateTree(masked))
    expect(masked.tree).not.toBe(withTree.tree)
    expect(masked.elements[1]).toBe(withTree.elements[1])
    expect(screenIdentityHash(masked)).toBe(screenIdentityHash(withTree))
  })

  it('returns the very state it was given when there is no redactor', () => {
    const state = stateWith({ value: 's3cret' })
    expect(maskObservedValues(state, undefined)).toBe(state)
  })
})

describe('the tree a masked state carries', () => {
  const handWritten = '[Viewport: 390x844] [2 elements]\n- textbox "hand written"'

  it('is rendered again from the masked elements on a web state whose value held a secret', () => {
    const state = { ...stateWith({ value: 'key s3cret here' }), tree: handWritten }
    const masked = maskObservedValues(state, redactor)
    expect(masked.elements[0].value).toBe('key [secret:TOKEN] here')
    expect(masked.tree).toBe(renderStateTree(masked))
    expect(masked.tree).not.toBe(handWritten)
  })

  it.each<[string, Partial<ScreenState['elements'][number]>]>([
    ['a chosen option label', { selectedOptions: [{ label: 's3cret', value: 'plain' }] }],
    ['a chosen option value attribute', { selectedOptions: [{ label: 'plain', value: 's3cret' }] }],
    ['a valuetext', { role: 'slider', attributes: { valuetext: 'at s3cret' } }],
    ['a valuenow', { role: 'slider', attributes: { valuenow: 's3cret' } }],
  ])('is rendered again on a web state where only %s held the secret', (_, element) => {
    const masked = maskObservedValues({ ...stateWith(element), tree: handWritten }, redactor)
    expect(masked.tree).toBe(renderStateTree(masked))
    expect(masked.tree).not.toBe(handWritten)
  })

  it('is the very string it was given on a web state whose values hold no secret', () => {
    const state = {
      ...stateWith({
        value: 'plain',
        selectedOptions: [{ label: 'one', value: '1' }],
        attributes: { valuetext: 'half', valuenow: '50' },
      }),
      tree: handWritten,
    }
    expect(maskObservedValues(state, redactor).tree).toBe(handWritten)
  })

  it("is the very string it was given on an android state, while the element's value is masked", () => {
    const state: ScreenState = {
      ...stateWith({ value: 'key s3cret' }),
      platform: 'android',
      tree: handWritten,
    }
    const masked = maskObservedValues(state, redactor)
    expect(masked.elements[0].value).toBe('key [secret:TOKEN]')
    expect(masked.tree).toBe(handWritten)
  })

  it.each([
    ['a plain secret', 's3cret'],
    ['a secret with a quote and a backslash', 'pa"ss\\word'],
  ])("prints the marker inside a field's value and not %s, on a web state the builder made", (_, secret) => {
    const { state } = buildScreenState({
      platform: 'web',
      nodes: [
        { role: 'textbox', name: 'API key', value: `key ${secret} here` },
        { role: 'button', name: 'Save' },
      ],
      viewport: { width: 390, height: 844 },
      scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 844 },
      coordSpace: 'viewport',
      timestamp: 1700000000000,
    })
    expect(state.tree).toContain(`value: ${JSON.stringify(`key ${secret} here`)}`)

    const masked = maskObservedValues(state, new SecretRedactor(new SecretStore({ KEY: secret })))

    expect(masked.tree).toContain('- textbox "API key" [ref=e1] value: "key [secret:KEY] here"')
    expect(masked.tree).not.toContain(secret)
    expect(masked.tree).not.toContain(JSON.stringify(secret).slice(1, -1))
  })

  it('leaves the given state as it was', () => {
    const state = { ...stateWith({ value: 'key s3cret' }), tree: handWritten }
    maskObservedValues(state, redactor)
    expect(state.tree).toBe(handWritten)
    expect(state.elements[0].value).toBe('key s3cret')
  })
})

describe('maskObservedTree', () => {
  it('masks what the page read gave a node, and its own text when it has a read value, at every depth', () => {
    const field: ObservedNode = {
      role: 'textbox',
      name: 's3cret',
      text: 'typed s3cret',
      read: {
        value: 'typed s3cret',
        selectedOptions: [{ label: 's3cret', value: 's3cret' }],
        attributes: { valuetext: 's3cret', tag: 'input' },
      },
    }
    const unread: ObservedNode = { role: 'paragraph', text: 'about s3cret' }
    const tree: ObservedNode[] = [
      {
        role: 'main',
        name: 's3cret',
        children: ['s3cret', { role: 'group', children: [field, unread] }],
      },
    ]
    const [main] = maskObservedTree(tree, redactor)
    expect(main.name).toBe('s3cret')
    expect(main.children?.[0]).toBe('s3cret')
    const group = main.children?.[1] as ObservedNode
    const [maskedField, maskedUnread] = group.children as ObservedNode[]
    expect(maskedField).toEqual({
      role: 'textbox',
      name: 's3cret',
      text: 'typed [secret:TOKEN]',
      read: {
        value: 'typed [secret:TOKEN]',
        selectedOptions: [{ label: '[secret:TOKEN]', value: '[secret:TOKEN]' }],
        attributes: { valuetext: '[secret:TOKEN]', tag: 'input' },
      },
    })
    expect(maskedUnread).toEqual(unread)
  })

  it("masks a declared secret in every text under a field at every depth, the field's value as before, and leaves every name and what is outside the field as it was", () => {
    const editor: ObservedNode = {
      role: 'textbox',
      name: 'Notes s3cret',
      read: { value: 'one s3cret\ntwo s3cret' },
      children: [
        { role: 'generic', text: 'one s3cret' },
        {
          role: 'generic',
          name: 'line s3cret',
          children: ['two s3cret', { role: 'text', text: 's3cret' }],
        },
      ],
    }
    const sibling: ObservedNode = { role: 'paragraph', name: 'by s3cret', text: 'outside s3cret' }
    const tree: ObservedNode[] = [{ role: 'main', children: [editor, sibling, 'loose s3cret'] }]

    expect(maskObservedTree(tree, redactor)).toEqual([
      {
        role: 'main',
        children: [
          {
            role: 'textbox',
            name: 'Notes s3cret',
            read: { value: 'one [secret:TOKEN]\ntwo [secret:TOKEN]' },
            children: [
              { role: 'generic', text: 'one [secret:TOKEN]' },
              {
                role: 'generic',
                name: 'line s3cret',
                children: ['two [secret:TOKEN]', { role: 'text', text: '[secret:TOKEN]' }],
              },
            ],
          },
          sibling,
          'loose s3cret',
        ],
      },
    ])
  })

  it('masks every text under a node the page read gave a value, whatever its role, and leaves its names and what is beside it as they were', () => {
    const editor: ObservedNode = {
      role: 'generic',
      read: { value: 'hello\n\ns3cret' },
      children: [
        { role: 'paragraph', text: 'hello' },
        { role: 'paragraph', text: 's3cret' },
        'loose s3cret',
        { role: 'list', children: [{ role: 'listitem', name: 'item s3cret', text: 'item s3cret' }] },
      ],
    }
    const beside: ObservedNode = { role: 'paragraph', text: 'beside s3cret' }
    const tree: ObservedNode[] = [
      { role: 'dialog', name: 'Compose', children: [editor, beside] },
    ]
    const before = structuredClone(tree)
    const freeze = (value: unknown): void => {
      if (typeof value !== 'object' || value === null) return
      Object.freeze(value)
      Object.values(value).forEach(freeze)
    }
    freeze(tree)

    expect(maskObservedTree(tree, redactor)).toEqual([
      {
        role: 'dialog',
        name: 'Compose',
        children: [
          {
            role: 'generic',
            read: { value: 'hello\n\n[secret:TOKEN]' },
            children: [
              { role: 'paragraph', text: 'hello' },
              { role: 'paragraph', text: '[secret:TOKEN]' },
              'loose [secret:TOKEN]',
              {
                role: 'list',
                children: [{ role: 'listitem', name: 'item s3cret', text: 'item [secret:TOKEN]' }],
              },
            ],
          },
          beside,
        ],
      },
    ])
    expect(tree).toEqual(before)
  })

  it('masks the value of a number field and a slider in their read value and valuenow at every depth, and keeps their limits', () => {
    const number: ObservedNode = {
      role: 'spinbutton',
      name: 'PIN',
      read: {
        value: '482193',
        attributes: { tag: 'input', inputType: 'number', valuenow: '482193', valuemin: '0' },
      },
    }
    const slider: ObservedNode = {
      role: 'slider',
      name: 'Code',
      read: {
        value: '482193',
        attributes: { valuenow: '482193', valuetext: 'code 482193', valuemax: '999999' },
      },
    }
    const plain: ObservedNode = {
      role: 'slider',
      name: 'Volume',
      read: { value: '42', attributes: { valuenow: '42', valuemin: '0', valuemax: '100' } },
    }
    const tree: ObservedNode[] = [
      { role: 'form', children: [number, { role: 'group', children: [slider, plain] }] },
    ]
    const [form] = maskObservedTree(tree, pinRedactor)
    const [maskedNumber, group] = form.children as ObservedNode[]
    const [maskedSlider, maskedPlain] = group.children as ObservedNode[]
    expect(maskedNumber.read).toEqual({
      value: '[secret:PIN]',
      attributes: { tag: 'input', inputType: 'number', valuenow: '[secret:PIN]', valuemin: '0' },
    })
    expect(maskedSlider.read).toEqual({
      value: '[secret:PIN]',
      attributes: {
        valuenow: '[secret:PIN]',
        valuetext: 'code [secret:PIN]',
        valuemax: '999999',
      },
    })
    expect(maskedPlain).toEqual(plain)
  })

  it('returns the very tree it was given when there is no redactor', () => {
    const tree: ObservedNode[] = [{ role: 'textbox', read: { value: 's3cret' } }]
    expect(maskObservedTree(tree, undefined)).toBe(tree)
  })
})
