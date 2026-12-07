export function readWindowScroll() {
  const docEl = document.documentElement
  return {
    width: window.innerWidth,
    height: window.innerHeight,
    offsetX: window.scrollX,
    offsetY: window.scrollY,
    contentWidth: docEl.scrollWidth,
    contentHeight: docEl.scrollHeight,
  }
}
