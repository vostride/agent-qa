type Target = (string | string[])[]

// The scripting condition can be in a media rule or inside a declaration, e.g.
// color: if(media(scripting: enabled): gray; else: black).
export function usesScriptStyles(elements: Element[]) {
  const scripting = /\(\s*scripting\s*[:)]/i
  function dependsOnScripts(sheet: CSSStyleSheet): boolean {
    if (scripting.test(sheet.media.mediaText)) return true
    for (const rule of sheet.cssRules) {
      if (scripting.test(rule.cssText)) return true
      if (rule instanceof CSSImportRule && rule.styleSheet && dependsOnScripts(rule.styleSheet)) return true
    }
    return false
  }
  return elements.some(element => scripting.test(element.getAttribute('style') ?? '') ||
    ('sheet' in element && element.sheet instanceof CSSStyleSheet && dependsOnScripts(element.sheet)))
}

// Each part descends into a frame. Within one part, selectors descend into open shadow roots.
export function describeTargets({ targets, privateFields }: { targets: Target[], privateFields: string }) {
  function find(target: Target) {
    let root: Document | ShadowRoot | null = document
    let node: Element | null = null
    for (const part of target) {
      for (const selector of [part].flat()) {
        node = root?.querySelector(selector) ?? null
        if (!node) throw new Error('The element changed during the scan')
        root = node.shadowRoot
      }
      root = (node as HTMLIFrameElement).contentDocument
    }
    return node!
  }

  function label(node: Element) {
    if (node.matches('html, body')) return node.ownerDocument.title
    if (node.matches(privateFields)) return ''
    const text = (node as HTMLElement).innerText?.trim().replaceAll(/\s+/g, ' ')
    return text || node.getAttribute('aria-label') || node.getAttribute('alt') || node.getAttribute('title') || ''
  }

  // Keep sibling positions up to the entry, never its position in the list.
  function ancestry(node: Element, row: Element | null) {
    const parts: string[] = []
    let positions = true
    for (let part: Element | null = node; part; part = part.parentElement) {
      if (part === row) positions = false
      if (part !== node && part !== row && part.matches(':is(div, span, p):only-child')) continue
      let tag = part.localName
      if (positions) {
        let index = 1
        for (let prior = part.previousElementSibling; prior; prior = prior.previousElementSibling) {
          if (prior.localName === tag) index++
        }
        if (index > 1) tag += `:nth-of-type(${index})`
      }
      parts.push(tag)
    }
    return parts.toReversed().join(' > ')
  }

  return targets.map(target => {
    const node = find(target)
    const row = node.closest('tr, li, article, [role="row"], [role="listitem"], [role="article"], [role="treeitem"]')
    const heading = row?.querySelector('th[scope="row"], [role="rowheader"], h1, h2, h3, h4, h5, h6, [role="heading"]')
    const record = row && label(heading ?? row)
    const leaf = target.at(-1)!
    const usePath = typeof leaf === 'string' && (heading || !leaf.startsWith('#') || (row && /\d/.test(leaf)))
    return { text: label(node), ...(record && { record }), ...(usePath && { ancestry: ancestry(node, row) }) }
  })
}
