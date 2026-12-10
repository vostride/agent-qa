// The live state of the element a checked ref names, read once in its own frame through that ref.
// Self-contained: Playwright serializes this function into the page, so every helper lives in its
// body. The element arrives untyped and is checked, since the signature names no DOM type.
// Visible is Playwright's meaning: `checkVisibility()`, a computed `visibility` of `visible` and a
// box with width and height; opacity is not read. Inert is the attribute on the element or on
// anything it is inside in the flat tree, through assigned slots and shadow hosts.
// Disabled is read as Playwright's enabled check reads it: on the control the element stands for,
// a native `disabled` (a disabled optgroup or fieldset included), or `aria-disabled="true"` up to
// the first explicit `false`, counted only for a role that supports it.
export function readTargetState(target: unknown, args: { role: string }) {
  if (!(target instanceof Element)) return null
  const ARIA_DISABLED_ROLES = [
    'application', 'button', 'composite', 'gridcell', 'group', 'input', 'link', 'menuitem',
    'scrollbar', 'separator', 'tab', 'checkbox', 'columnheader', 'combobox', 'grid', 'listbox',
    'menu', 'menubar', 'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'radiogroup', 'row',
    'rowheader', 'searchbox', 'select', 'slider', 'spinbutton', 'switch', 'tablist', 'textbox',
    'toolbar', 'tree', 'treegrid', 'treeitem',
  ]
  const NATIVE_CONTROLS = ['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION', 'OPTGROUP']

  const parentOf = (node: Element): Element | null =>
    node.parentElement ?? (node.parentNode instanceof ShadowRoot ? node.parentNode.host : null)

  const editable = (el: Element): boolean => el instanceof HTMLElement && el.isContentEditable
  const controlOf = (node: Element): Element => {
    let el = node
    if (!el.matches('input, textarea, select') && !editable(el)) {
      el = el.closest('button, [role=button], [role=checkbox], [role=radio]') ?? el
    }
    const control = 'a, input, textarea, button, select, [role=link], [role=button], '
      + '[role=checkbox], [role=radio]'
    if (!el.matches(control) && !editable(el)) {
      const label = el.closest('label')
      if (label?.control) el = label.control
    }
    return el
  }

  const nativelyDisabled = (el: Element): boolean => {
    if (!NATIVE_CONTROLS.includes(el.tagName)) return false
    if (el.hasAttribute('disabled')) return true
    if (el.tagName === 'OPTION' && el.closest('optgroup[disabled]')) return true
    const fieldset = el.closest('fieldset[disabled]')
    if (!fieldset) return false
    const legend = fieldset.querySelector(':scope > legend')
    return !legend || !legend.contains(el)
  }

  const ariaDisabledInChain = (el: Element): boolean => {
    for (let node: Element | null = el; node; node = parentOf(node)) {
      const value = (node.getAttribute('aria-disabled') ?? '').toLowerCase()
      if (value === 'true') return true
      if (value === 'false') return false
    }
    return false
  }

  // The entry's role stands for the target itself; a control it was retargeted to is read by its
  // own role attribute, or as a native control.
  const supportsAriaDisabled = (el: Element): boolean => {
    if (el === target) return ARIA_DISABLED_ROLES.includes(args.role)
    const explicit = el.getAttribute('role')?.trim().split(/\s+/)[0]
    if (explicit) return ARIA_DISABLED_ROLES.includes(explicit)
    return NATIVE_CONTROLS.includes(el.tagName)
  }

  const control = controlOf(target)
  const disabled = nativelyDisabled(control)
    || (supportsAriaDisabled(control) && ariaDisabledInChain(control))
  const rect = target.getBoundingClientRect()
  const visible = target.checkVisibility()
    && window.getComputedStyle(target).visibility === 'visible'
    && rect.width > 0
    && rect.height > 0

  const flatParentOf = (node: Element): Element | null =>
    node.assignedSlot ?? node.parentElement
      ?? (node.parentNode instanceof ShadowRoot ? node.parentNode.host : null)
  let inert = false
  for (let node: Element | null = target; node && !inert; node = flatParentOf(node)) {
    inert = node.hasAttribute('inert')
  }

  return {
    box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    disabled,
    visible,
    inert,
  }
}
