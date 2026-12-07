import { describe, expect, it } from 'vitest'
import { screenIdentityHash, type ObservedNode, type ScreenState } from '@vostride/agent-qa-schema'
import { maskObservedTree, maskObservedValues } from '../mask-observation.js'
import { SecretRedactor, SecretStore } from '../secrets.js'
import { makeScreenState } from '../testing/screen-fixtures.js'

const redactor = new SecretRedactor(new SecretStore({ TOKEN: 's3cret' }))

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

  it('leaves every name as it was, with the tree text, the folded text, the labels, the bounds and the state', () => {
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
    expect(masked.tree).toBe(withTree.tree)
    expect(masked.elements[1]).toBe(withTree.elements[1])
    expect(screenIdentityHash(masked)).toBe(screenIdentityHash(withTree))
  })

  it('returns the very state it was given when there is no redactor', () => {
    const state = stateWith({ value: 's3cret' })
    expect(maskObservedValues(state, undefined)).toBe(state)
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

  it('returns the very tree it was given when there is no redactor', () => {
    const tree: ObservedNode[] = [{ role: 'textbox', read: { value: 's3cret' } }]
    expect(maskObservedTree(tree, undefined)).toBe(tree)
  })
})
