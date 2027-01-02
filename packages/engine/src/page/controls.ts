// These helpers are evaluated in Chromium, including when scripts in the app are disabled.
export function atBox({ elements, box }: { elements: Element[], box?: string }) {
  let match = -1
  for (const [i, element] of elements.entries()) {
    const { x, y, width, height } = element.getBoundingClientRect()
    if ([x, y, width, height].map(Math.round).join() !== box) continue
    if (match !== -1) return -1
    match = i
  }
  return match
}

export function saveScroll(element: Element) {
  const positions: { node: Element, top: number, left: number }[] = []
  for (let node: Node | null = element; node; node = node instanceof ShadowRoot ? node.host : node.parentNode) {
    if (node instanceof Element && (node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth)) {
      positions.push({ node, top: node.scrollTop, left: node.scrollLeft })
    }
  }
  return () => {
    for (const { node, top, left } of positions) node.scrollTo({ top, left, behavior: 'instant' })
  }
}

// Register before the app's window listeners. Otherwise a press we stop after
// a redraw can already have saved something by the time we try the replacement.
export function interceptInput() {
  if (document.defaultView !== top) return
  const key = Symbol.for('vostride.input')
  const { get } = Reflect
  const check = (event: Event) => get(globalThis, key)?.(event)
  for (const type of ['pointerover', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    globalThis.addEventListener(type, check, true)
  }
}

type Part = { text: string, words: string, visible: boolean, inside: boolean, otherControl?: string, generated?: boolean }
type Binding = { record: string, attributes: string, appearance: string, parts: Part[] }

// Even on a pinned element, the last pointer move can change what row it acts on.
// Compare it from before the final reading until the first actual input reaches the page.
export function guardBinding(element: Element, { coveredBy, privateFields, previous }: {
  coveredBy: ReturnType<typeof obstruction>, privateFields: string, previous?: { initial?: Binding, original?: Binding, pointed: boolean }
}) {
  const root = element.getRootNode() as Document | ShadowRoot
  const roots = new Set([document, root])

  // Many apps have a variable of their own called URL. A link resolves an address without it.
  const link = document.createElement('a')
  function address(node: Element, name: string) {
    const value = node.getAttribute(name)
    if (value === null) return null
    // An empty form action submits to this document, even with a different <base>.
    if (name !== 'href' && value === '') return location.href
    link.setAttribute('href', value)
    return link.href
  }

  const controls = 'button, input[type="submit"], input[type="button"], a[href], [role="button"], [role="link"]'
  function part(node: Element, text: string, words = text): Part {
    const control = node.closest(controls)
    return {
      text, words, visible: node.checkVisibility({ visibilityProperty: true }), inside: element.contains(node),
      // With everything it says, because a control that is already there must not get another name.
      otherControl: control && !control.contains(element)
        ? JSON.stringify([control.textContent, [control, ...control.querySelectorAll('*')].flatMap(facts)], normalize) : undefined,
    }
  }

  function labelsOf(node: Element) {
    return [
      ...(node.ariaLabelledByElements ?? []).map(label => label.textContent),
      node.getAttribute('aria-label'), node.getAttribute('alt'),
      node instanceof SVGElement && node.querySelector(':scope > title')?.textContent,
      // Beside text a title is only a tooltip.
      !node.textContent.trim() && node.getAttribute('title'),
    ].filter(Boolean)
  }

  // Icons, fields and links say more than their visible text.
  function facts(node: Element) {
    const field = node instanceof HTMLInputElement || node instanceof HTMLSelectElement || node instanceof HTMLTextAreaElement
    return [
      ...labelsOf(node),
      ...['role', 'aria-checked', 'aria-disabled', 'aria-level'].map(name => node.getAttribute(name)),
      ...['href', 'action', 'formaction'].map(name => address(node, name)),
      node instanceof SVGSVGElement && node.textContent,
      // Many pages write a new token into a hidden field each time.
      field && node.type !== 'hidden' && node.value,
      node instanceof HTMLInputElement && node.checked,
    ].filter(Boolean)
  }

  // The reading shows what is in a field and every option of a list.
  function contentOf(node: Element) {
    if (node.matches(privateFields)) return '[private]'
    if (node instanceof HTMLSelectElement) return Array.from(node.options, option => option.label).join(' ')
    if (node instanceof HTMLInputElement && ['checkbox', 'file', 'hidden', 'radio'].includes(node.type)) return
    if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) return node.value
  }

  function details(node: Element) {
    const found = facts(node)
    // Check addresses here too, but only what the reading shows can add words to it.
    const words = [...labelsOf(node), contentOf(node)].filter(Boolean).join(' ')
    return found.length || node.matches(controls) ? [part(node, JSON.stringify(found, normalize), words)] : []
  }

  function normalize(_: string, value: unknown) {
    return typeof value === 'string' ? value.replaceAll(/\s+/g, ' ').trim() : value
  }

  // Keep hidden text too. A hint becoming visible leaves every text node in
  // place, whereas rewriting "Free" as "Free today" changes one of them.
  function wordsOf(entry: Element) {
    const words: Part[] = []
    const walk = document.createTreeWalker(entry, globalThis.NodeFilter.SHOW_TEXT)
    for (let node = walk.nextNode(); node; node = walk.nextNode()) {
      const text = node.textContent?.trim()
      if (!text) continue
      words.push(part(node.parentElement!, text))
    }
    return words
  }

  // CSS can write an arrow or a whole hint, and both count in the accessible name.
  function generatedBy(node: Element) {
    return ['::before', '::after'].flatMap(pseudo => {
      const { content, display, visibility } = getComputedStyle(node, pseudo)
      if (['none', 'normal', '""'].includes(content)) return []
      const found = part(node, content.replaceAll(/attr\(\s*([\w-]+)[^)]*\)/g, (_, name: string) => node.getAttribute(name) ?? ''))
      return [{ ...found, generated: true, visible: found.visible && display !== 'none' && visibility === 'visible' }]
    })
  }

  // A refresh can write the same row again, or add another one. That is no change.
  function describe() {
    const entry = element.closest('li, tr, article, [role="listitem"], [role="row"], [role="article"], [role="treeitem"]') ?? element
    // A class can switch visible headings without touching either one.
    const headings = [...roots].flatMap(node => [...node.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')])
    const texts = [element, entry, ...headings]
    // A label or the button's form may live outside the row.
    const labels = [...(element as HTMLInputElement).labels ?? []]
    const form = element instanceof HTMLButtonElement || element instanceof HTMLInputElement ? element.form : element.closest('form')
    const nodes = texts.flatMap(node => [node, ...node.querySelectorAll('*')])
    const parts = nodes.flatMap(details)
    const generated = nodes.flatMap(generatedBy)
    const record = JSON.stringify([
      element.matches(':disabled'),
      labels.map(label => label.textContent),
      form && (address(form, 'action') ?? location.href),
      form?.getAttribute('method'),
      (element instanceof HTMLButtonElement || element instanceof HTMLInputElement) &&
        [element.name, element.type, element.value, element.getAttribute('formmethod')],
      // The row can move below another heading. Outside its web component the order says nothing.
      texts.map(node => root.contains(node) && node.compareDocumentPosition(element) & node.DOCUMENT_POSITION_FOLLOWING),
    ], normalize)
    const attributes = JSON.stringify(parts.map(part => part.text))
    const appearance = JSON.stringify([
      texts.map(node => [
        node.checkVisibility({ visibilityProperty: true }),
        node instanceof HTMLElement ? node.innerText : node.textContent,
      ]),
      parts.map(part => part.visible),
      generated.filter(part => part.visible).map(part => part.text),
    ], normalize)
    return { record, attributes, appearance, parts: [...parts, ...[entry, ...headings].flatMap(wordsOf), ...generated] }
  }

  // Under the pointer an icon or a hint can fade in. Read the row as it looks once that is over.
  function binding() {
    const fades = [...roots].flatMap(node => node.getAnimations() as CSSTransition[])
      .filter(fade => ['display', 'visibility'].includes(fade.transitionProperty))
      .map(fade => ({ fade, time: fade.currentTime }))
    for (const { fade } of fades) fade.currentTime = fade.effect!.getComputedTiming().endTime!
    const description = describe()
    for (const { fade, time } of fades) fade.currentTime = time
    return description
  }

  // History and field values can both change without a DOM mutation.
  function fieldValues() {
    return [...roots].flatMap(node => [...node.querySelectorAll<HTMLInputElement>('input, select, textarea')])
      .map(field => ({ field, value: field.value, checked: field.checked }))
  }
  // Keep the first description in the page. A replacement can look identical in the
  // accessibility tree but submit to a different address or carry different values.
  const initial = previous?.initial ?? (element.isConnected ? binding() : undefined)
  let original = previous?.original ?? initial
  // Without a doctype, a bare :hover can miss a button even when its hover style applies.
  const hovered = () => element.matches(':scope:hover')
  let pointed = previous?.original ? previous.pointed : hovered()
  let unchanged = !previous?.original || matches()
  let page: string | undefined
  let fields: ReturnType<typeof fieldValues>
  let written = false
  let used = false
  const key = globalThis.Symbol.for('vostride.input')
  const { get, set, deleteProperty } = globalThis.Reflect
  type Block = 'detached' | 'changed' | { blockedBy: string }
  let blocked: Block | undefined
  const { promise, resolve } = Promise.withResolvers<Block | undefined>()
  function block(reason: Block) {
    blocked ??= reason
    resolve(blocked)
  }
  function checkCover() {
    if (!element.isConnected) return block('detached')
    if (!element.checkVisibility({ visibilityProperty: true }) || element.matches(':disabled')) return block('changed')
    const cover = coveredBy()
    if (cover) block({ blockedBy: cover })
  }
  function check() {
    written = true
    checkCover()
  }
  const watcher = new MutationObserver(check)
  // Typing and choosing need no pointer.
  const entered = () => { used = true }
  function stop() {
    resolve(undefined)
    watcher.disconnect()
    element.removeEventListener('input', entered)
    globalThis.removeEventListener('mousemove', moved)
    if (get(globalThis, key) === guard) deleteProperty(globalThis, key)
  }
  function stale() {
    if (watcher.takeRecords().length) check()
    if (blocked) return true
    written ||= page !== location.href || fields.some(({ field, value, checked }) => field.value !== value || field.checked !== checked)
    if (!written) return false
    if (!element.isConnected || !original) return true
    // A script may only get round to its buttons after the last reading.
    const current = binding()
    if (!matches(current) && !additions(original, current, false)) return true
    original = current
    written = false
    page = location.href
    fields = fieldValues()
    return false
  }
  function moved() {
    checkCover()
    // Clear a harmless refresh before :active changes the appearance of a pressed button.
    stale()
  }
  function matches(current?: Binding) {
    if (!element.isConnected) return false
    current ??= binding()
    return current.record === original?.record && current.attributes === original.attributes && current.appearance === original.appearance
  }
  // CSS has taken effect at pointerover, before the page can react. A script can
  // add buttons and links then, but must not change an existing status.
  function additions(before: Binding, after: Binding, css: boolean) {
    if (before.record !== after.record) return false
    const [old, now] = [before, after].map(({ parts }) => css ? parts.filter(part => !part.generated) : parts) as [Part[], Part[]]
    let index = 0
    let added = css
    for (const part of now) {
      const prior = old[index]
      if (prior?.text !== part.text || prior.otherControl !== part.otherControl) {
        if (!part.otherControl) return false
        added = true
        continue
      }
      if (prior.visible !== part.visible) {
        if (!css && (prior.visible || !part.otherControl)) return false
        added = true
      }
      index++
    }
    return added && index === old.length
  }
  // The words that have come into view since the first description, and those that made room for them.
  function effect() {
    stale()
    function without(texts: string[], others: string[]) {
      const rest = [...others]
      return texts.filter(text => {
        const at = rest.indexOf(text)
        if (at !== -1) rest.splice(at, 1)
        return at === -1
      }).join(' ')
    }
    function change(counts: (part: Part) => boolean) {
      function words(binding?: Binding) {
        return binding?.parts.filter(part => part.visible && part.words && counts(part)).map(part => part.words) ?? []
      }
      const before = words(initial)
      const after = words(original)
      return { shown: without(after, before), hidden: without(before, after) }
    }
    // Another button can add to the row's text, but to the name only from inside, such as Close in a tab.
    return { name: change(part => part.inside || !part.otherControl), row: change(() => true) }
  }
  // Leaving the previous control can change a destination before pointerover.
  // Only the appearance of the row can be attributed to the pointer.
  function enter() {
    if (page || pointed || !unchanged || !hovered()) return
    const current = binding()
    if (current.record !== original?.record || current.attributes !== original.attributes) return block('changed')
    original = current
    pointed = true
  }
  function guard(event: Event) {
    if (!event.isTrusted) return
    if (event.type === 'pointerover') return enter()
    if (!page) return
    if (!stale()) {
      used = true
      return stop()
    }
    block('changed')
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  function watch() {
    if (!element.isConnected) return block('detached')
    // A fade can still be absent from the accessibility tree while a script
    // has already changed the form. Check before taking the new baseline.
    const current = binding()
    if (original && !matches(current) && !additions(original, current, !pointed)) return block('changed')
    original = current
    pointed = true
    fields = fieldValues()
    page = location.href
    for (const node of roots) watcher.observe(node, { childList: true, subtree: true, characterData: true, attributes: true })
    globalThis.addEventListener('mousemove', moved)
    element.addEventListener('input', entered)
  }
  set(globalThis, key, guard)
  return {
    initial, watch, stale, stop, hovered, effect, stopped: promise,
    compare() { unchanged = matches() },
    // The pointer reached a replacement before we did, so its effect and a change look alike.
    get unclear() { return !pointed && !unchanged && hovered() },
    get original() { return original }, get pointed() { return pointed }, get blocked() { return blocked }, get used() { return used },
  }
}

export function obstruction(element: Element) {
  return function coveredBy() {
    for (const rect of element.getClientRects()) {
      const left = Math.max(rect.left, 0)
      const top = Math.max(rect.top, 0)
      const right = Math.min(rect.right, innerWidth)
      const bottom = Math.min(rect.bottom, innerHeight)
      if (left >= right || top >= bottom) continue
      const x = (left + right) / 2
      const y = (top + bottom) / 2
      let hit = document.elementFromPoint(x, y)
      while (hit?.shadowRoot) {
        const child = hit.shadowRoot.elementFromPoint(x, y)
        if (!child || child === hit) break
        hit = child
      }
      if (!hit) return
      for (let node: Node | null = hit; node; node = node instanceof ShadowRoot ? node.host : node.parentNode) {
        if (node === element) return
      }
      const name = hit.ariaLabel || (hit instanceof HTMLElement ? hit.innerText : '')
      const kind = hit.role || hit.localName
      return name.trim() ? kind + ' “' + name.trim().replaceAll(/\s+/g, ' ').slice(0, 100) + '”' : kind
    }
  }
}

export function optionFor(element: Element, option: string) {
  if (!(element instanceof HTMLSelectElement)) return { because: 'This control is not a list of options.' }
  const options = Array.from(element.options)
  const choices = options.filter(o => o.label === option || o.value === option)
  if (!choices.length) return { because: 'No option has the label or value “' + option + '”.', offered: options.flatMap(o => [o.label, o.value]) }
  if (choices.length !== 1) return { because: 'More than one option matches “' + option + '”.' }
  const choice = choices[0]!
  if (choice.matches(':disabled')) return { because: 'The option is disabled.', disabled: true }
  if (choice.selected && element.selectedOptions.length === 1) return { because: 'That option is already selected.' }
  return { option: { label: choice.label, value: choice.value } }
}
