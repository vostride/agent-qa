// The scroll compound's page functions. Playwright serializes each one into the page or a frame,
// so every helper lives in its body. The signatures name no DOM type: the Node side reads these
// declarations without the DOM lib.

export type ScrollAxis = 'horizontal' | 'vertical'
export type ProbeBox = { left: number; top: number; right: number; bottom: number }
export type ScrollerOffsets = { x: number; y: number; maxX: number; maxY: number }
export type ScrollerState = {
  offsets: Map<unknown, ScrollerOffsets>
  target: unknown
  listener: (event: { target: unknown }) => void
}

// Before the wheel: every element that can scroll on the swiped axis (range above 0 and a
// scrolling overflow) plus the document scroller, mapped to its offsets, and a once-only passive
// wheel listener on window that records the event target. The state is returned as a handle only;
// nothing is written to window or the DOM.
export function snapshotScrollers(axis: ScrollAxis): ScrollerState {
  const root = document.scrollingElement ?? document.documentElement
  const read = (el: Element): ScrollerOffsets => ({
    x: el.scrollLeft,
    y: el.scrollTop,
    maxX: el.scrollWidth - el.clientWidth,
    maxY: el.scrollHeight - el.clientHeight,
  })
  const scrolls = (value: string): boolean => value === 'auto' || value === 'scroll' || value === 'overlay'
  const rootStyle = window.getComputedStyle(document.documentElement)
  const bodyPropagates = rootStyle.overflowX === 'visible' && rootStyle.overflowY === 'visible'
  const offsets = new Map<unknown, ScrollerOffsets>()
  offsets.set(root, read(root))
  const all = document.querySelectorAll('*')
  for (let i = 0; i < all.length; i += 1) {
    const el = all[i]
    if (el === root || el === document.documentElement) continue
    if (el === document.body && bodyPropagates) continue
    const o = read(el)
    if (!((axis === 'vertical' ? o.maxY : o.maxX) > 0)) continue
    const style = window.getComputedStyle(el)
    if (!scrolls(axis === 'vertical' ? style.overflowY : style.overflowX)) continue
    offsets.set(el, o)
  }
  const state: ScrollerState = { offsets, target: null, listener: () => undefined }
  state.listener = (event) => {
    state.target = event.target
  }
  window.addEventListener('wheel', state.listener, { capture: true, once: true, passive: true })
  return state
}

// After the wheel: the chain is the recorded target and its ancestors that were snapshotted, in
// order, then the document scroller. Returns the aligned before/after offsets, or nothing (and
// removes the listener) when no wheel event was observed.
export function readPointerChain(state: ScrollerState) {
  if (!state.target) {
    window.removeEventListener('wheel', state.listener, { capture: true })
    return undefined
  }
  const root = document.scrollingElement ?? document.documentElement
  const chain: Element[] = []
  if (state.target instanceof Node) {
    for (let node: Node | null = state.target; node; node = node.parentElement) {
      if (node instanceof Element && state.offsets.has(node) && !chain.includes(node)) chain.push(node)
    }
  }
  if (!chain.includes(root)) chain.push(root)
  return {
    before: chain.map((el) => state.offsets.get(el)),
    after: chain.map((el) => ({
      x: el.scrollLeft,
      y: el.scrollTop,
      maxX: el.scrollWidth - el.clientWidth,
      maxY: el.scrollHeight - el.clientHeight,
    })),
  }
}

// Runs in each frame over the candidates Playwright found there: hidden, unknown, or visible with
// the visible part of its box in the frame's viewport.
export function judgeCandidates(elements: unknown[]) {
  const root = document.documentElement
  const rootStyle = window.getComputedStyle(root)
  const bodyPropagates = rootStyle.overflowX === 'visible' && rootStyle.overflowY === 'visible'
  const parentOf = (node: Element): Element | null =>
    node.assignedSlot ?? node.parentElement ??
    (node.parentNode instanceof ShadowRoot ? node.parentNode.host : null)
  const clips = (node: Element): boolean => {
    const style = window.getComputedStyle(node)
    return style.overflowX !== 'visible' || style.overflowY !== 'visible'
  }
  const escapes = (node: Element): boolean => {
    const position = window.getComputedStyle(node).position
    return position === 'fixed' || position === 'absolute'
  }
  const contentRects = (node: Node): DOMRect[] => {
    const range = document.createRange()
    range.selectNodeContents(node)
    return Array.from(range.getClientRects())
  }
  const scopeOf = (node: Element): Document | ShadowRoot => {
    const scope = node.getRootNode()
    if (scope instanceof Document || scope instanceof ShadowRoot) return scope
    throw new Error('the element is in no document')
  }
  const replaced = /^(IMG|VIDEO|CANVAS|IFRAME|EMBED|OBJECT|SVG|INPUT|TEXTAREA|SELECT)$/
  const unpainted = (s: CSSStyleDeclaration): boolean =>
    s.backgroundImage === 'none' && /^(transparent|rgba\(.*,\s*0\))$/.test(s.backgroundColor)
  const emptyPseudo = (p: CSSStyleDeclaration): boolean =>
    p.content === 'none' || p.content === 'normal' || (p.content === '""' && unpainted(p))
  const transparent = (node: Element, x: number, y: number): boolean => {
    const s = window.getComputedStyle(node)
    if (s.opacity === '0') return true
    if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml') return false
    if (replaced.test(node.tagName)) return false
    // A shadow tree's boxes are retargeted to its host, so a host is never seen through.
    if (node.shadowRoot || node.tagName.includes('-')) return false
    if (!unpainted(s) || s.backdropFilter !== 'none') return false
    if (!emptyPseudo(window.getComputedStyle(node, '::before'))) return false
    if (!emptyPseudo(window.getComputedStyle(node, '::after'))) return false
    return !contentRects(node).some(
      (t) => t.left <= x && x <= t.right && t.top <= y && y <= t.bottom,
    )
  }
  const judge = (el: Element): { state: string; rect?: ProbeBox } => {
    const style = window.getComputedStyle(el)
    if (style.visibility !== 'visible') return { state: 'hidden' }
    for (let n: Element | null = el; n; n = parentOf(n)) {
      if (window.getComputedStyle(n).opacity === '0') return { state: 'hidden' }
    }
    const rect = el.getBoundingClientRect()
    let r: ProbeBox = rect
    const byText = style.display === 'contents' || rect.width === 0 || rect.height === 0
    if (byText) {
      // A zero-area box that clips its own content shows none of its text.
      const clipped = clips(el) || style.clip !== 'auto' || style.clipPath !== 'none'
      if (style.display !== 'contents' && clipped) return { state: 'unknown' }
      const rects = contentRects(el).filter((t) => t.width > 0 && t.height > 0)
      if (rects.length === 0) return { state: 'unknown' }
      r = {
        left: Math.min(...rects.map((t) => t.left)),
        top: Math.min(...rects.map((t) => t.top)),
        right: Math.max(...rects.map((t) => t.right)),
        bottom: Math.max(...rects.map((t) => t.bottom)),
      }
    } else if (rect.width < 2 || rect.height < 2) {
      return { state: 'hidden' }
    }
    let left = Math.max(r.left, 0)
    let top = Math.max(r.top, 0)
    let right = Math.min(r.right, window.innerWidth)
    let bottom = Math.min(r.bottom, window.innerHeight)
    if (!(right > left && bottom > top)) return { state: 'hidden' }
    let positioned = escapes(el)
    for (let a = parentOf(el); a && a !== root; a = parentOf(a)) {
      if (!(a === document.body && bodyPropagates) && !positioned && clips(a)) {
        const b = a.getBoundingClientRect()
        const cl = b.left + a.clientLeft
        const ct = b.top + a.clientTop
        left = Math.max(left, cl)
        top = Math.max(top, ct)
        right = Math.min(right, cl + a.clientWidth)
        bottom = Math.min(bottom, ct + a.clientHeight)
        if (!(right > left && bottom > top)) return { state: 'unknown' }
      }
      if (escapes(a)) positioned = true
    }
    if (right - left < 2 || bottom - top < 2) return { state: 'unknown' }
    const x = (left + right) / 2
    const y = (top + bottom) / 2
    const seen = { state: 'visible', rect: { left, top, right, bottom } }
    for (const hit of scopeOf(el).elementsFromPoint(x, y)) {
      if (hit === el || el.contains(hit)) return seen
      if (style.pointerEvents === 'none' || byText) {
        for (let a = parentOf(el); a; a = parentOf(a)) {
          if (a === hit) return seen
        }
      }
      if (!transparent(hit, x, y)) return { state: 'unknown' }
    }
    return { state: 'unknown' }
  }
  return elements.map((el) => {
    if (!(el instanceof Element)) throw new Error('a candidate is not an element')
    return judge(el)
  })
}

// In the parent frame: projects a box from a child frame's viewport through its frame element
// into the parent's viewport, or null when it cannot be judged: a frame element whose computed
// visibility is not `visible`, opacity 0 or a transform or zoom on the frame element or a
// flat-tree ancestor, an empty result after the content box, clipping ancestors and the viewport,
// or a hit test at its centre that lands on anything but the frame element.
// Its flat-tree walk and clip rules are a copy of judgeCandidates', without the positioned skip.
export function projectThroughFrame(frameElement: unknown, box: ProbeBox): ProbeBox | null {
  if (!(frameElement instanceof Element)) throw new Error('the frame element is not an element')
  const el = frameElement
  const root = document.documentElement
  const rootStyle = window.getComputedStyle(root)
  const bodyPropagates = rootStyle.overflowX === 'visible' && rootStyle.overflowY === 'visible'
  const parentOf = (node: Element): Element | null =>
    node.assignedSlot ?? node.parentElement ??
    (node.parentNode instanceof ShadowRoot ? node.parentNode.host : null)
  const clips = (node: Element): boolean => {
    const style = window.getComputedStyle(node)
    return style.overflowX !== 'visible' || style.overflowY !== 'visible'
  }
  if (window.getComputedStyle(el).visibility !== 'visible') return null
  for (let n: Element | null = el; n; n = parentOf(n)) {
    if (window.getComputedStyle(n).opacity === '0') return null
  }
  for (let n: Element | null = el; n; n = parentOf(n)) {
    const style = window.getComputedStyle(n)
    if (style.transform !== 'none') return null
    const zoom = Number.parseFloat(style.zoom)
    if (Number.isFinite(zoom) && zoom !== 1) return null
  }
  const style = window.getComputedStyle(el)
  const padLeft = Number.parseFloat(style.paddingLeft) || 0
  const padTop = Number.parseFloat(style.paddingTop) || 0
  const padRight = Number.parseFloat(style.paddingRight) || 0
  const padBottom = Number.parseFloat(style.paddingBottom) || 0
  const r = el.getBoundingClientRect()
  const ox = r.left + el.clientLeft + padLeft
  const oy = r.top + el.clientTop + padTop
  let left = Math.max(box.left + ox, ox, 0)
  let top = Math.max(box.top + oy, oy, 0)
  let right = Math.min(box.right + ox, ox + el.clientWidth - padLeft - padRight, window.innerWidth)
  let bottom = Math.min(box.bottom + oy, oy + el.clientHeight - padTop - padBottom, window.innerHeight)
  if (!(right > left && bottom > top)) return null
  for (let a = parentOf(el); a && a !== root; a = parentOf(a)) {
    if (a === document.body && bodyPropagates) continue
    if (!clips(a)) continue
    const b = a.getBoundingClientRect()
    const cl = b.left + a.clientLeft
    const ct = b.top + a.clientTop
    left = Math.max(left, cl)
    top = Math.max(top, ct)
    right = Math.min(right, cl + a.clientWidth)
    bottom = Math.min(bottom, ct + a.clientHeight)
    if (!(right > left && bottom > top)) return null
  }
  const scope = el.getRootNode()
  if (!(scope instanceof Document || scope instanceof ShadowRoot)) {
    throw new Error('the frame element is in no document')
  }
  const hit = scope.elementFromPoint((left + right) / 2, (top + bottom) / 2)
  if (hit !== el) return null
  return { left, top, right, bottom }
}
