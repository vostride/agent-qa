// Self-contained: Playwright serializes this function into the page, so every helper lives in
// its body. The element arrives untyped and is checked, since the signature names no DOM type.
export function scrollContainer(target: unknown, args: [number, number, string]) {
  if (!(target instanceof Element)) return null
  const [dx, dy, axis] = args
  const el = target

  const prop = axis === 'horizontal' ? 'scrollLeft' : 'scrollTop'
  const maxOf = (node: Element): number => axis === 'horizontal'
    ? node.scrollWidth - node.clientWidth
    : node.scrollHeight - node.clientHeight
  const boundsOf = () => {
    const rect = el.getBoundingClientRect()
    return {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    }
  }
  const scrollable = (node: Element): boolean => {
    const style = window.getComputedStyle(node)
    const overflow = axis === 'horizontal' ? style.overflowX : style.overflowY
    const clips = overflow === 'auto' || overflow === 'scroll' || overflow === 'hidden'
    return clips && maxOf(node) > 0
  }

  // A body whose overflow propagates to the viewport is not a scroll container; the
  // document scroller stands for the page in standards and quirks mode alike.
  const scroller = document.scrollingElement
  const rootStyle = window.getComputedStyle(document.documentElement)
  const bodyPropagates = rootStyle.overflowX === 'visible' && rootStyle.overflowY === 'visible'
  const isDocumentScroller = (node: Element): boolean =>
    node === document.documentElement ||
    node === scroller ||
    (bodyPropagates && node === document.body)
  const parentOf = (node: Element): Element | null => {
    if (node.assignedSlot) return node.assignedSlot
    if (node.parentElement) return node.parentElement
    const parent = node.parentNode
    return parent instanceof ShadowRoot ? parent.host : null
  }

  // The element itself, then its nearest scrollable ancestor over the flat tree.
  if (!isDocumentScroller(el)) {
    if (scrollable(el)) {
      const before = el[prop]
      el.scrollBy(dx, dy)
      const after = el[prop]
      return {
        bounds: boundsOf(),
        scrolledContainer: 'element',
        scrolled: before !== after,
        offsets: { before, after, max: maxOf(el) },
      }
    }
    for (
      let parent = parentOf(el);
      parent && !isDocumentScroller(parent);
      parent = parentOf(parent)
    ) {
      if (!scrollable(parent)) continue
      const before = parent[prop]
      parent.scrollBy(dx, dy)
      const after = parent[prop]
      return {
        bounds: boundsOf(),
        scrolledContainer: 'ancestor',
        scrolled: before !== after,
        offsets: { before, after, max: maxOf(parent) },
      }
    }
  }

  // The document scroller, whose offsets prove something only when it has range on this axis.
  if (!scroller) {
    const x = window.scrollX
    const y = window.scrollY
    window.scrollBy(dx, dy)
    return {
      bounds: boundsOf(),
      scrolledContainer: 'documentElement',
      scrolled: x !== window.scrollX || y !== window.scrollY,
    }
  }
  const before = scroller[prop]
  scroller.scrollBy(dx, dy)
  const after = scroller[prop]
  const max = maxOf(scroller)
  return {
    bounds: boundsOf(),
    scrolledContainer: 'documentElement',
    scrolled: before !== after,
    ...(max > 0 ? { offsets: { before, after, max } } : {}),
  }
}
