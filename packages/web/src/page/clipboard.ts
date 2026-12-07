export function dispatchPaste(text: string) {
  const el = document.activeElement
  if (!el) return
  const dt = new DataTransfer()
  dt.setData('text/plain', text)
  el.dispatchEvent(
    new ClipboardEvent('paste', {
      clipboardData: dt,
      bubbles: true,
      cancelable: true,
    }),
  )
}

export function writeClipboardText(text: string) {
  return navigator.clipboard.writeText(text)
}
