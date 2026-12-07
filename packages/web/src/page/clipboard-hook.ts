// An init script: it runs in every new document before the page's own scripts and reports the
// app's clipboard writes through the binding it is handed. It adds nothing to the page but the
// replaced methods and the one listener.
export function installClipboardHook(binding: string) {
  const report = (via: string, text: unknown) => {
    const send = (window as typeof window & Record<string, unknown>)[binding]
    if (typeof send !== 'function' || typeof text !== 'string' || text.length === 0) return
    try {
      Promise.resolve(send({ via, text })).catch(() => {})
    } catch {}
  }
  // A write is reported only once the browser accepted it; the app gets the original promise.
  const proto: { writeText?: unknown; write?: unknown } | undefined =
    typeof Clipboard === 'function' ? Clipboard.prototype : undefined
  if (proto && typeof proto.writeText === 'function') {
    const writeText = proto.writeText
    proto.writeText = function (this: unknown, data: unknown) {
      let text: string | undefined
      try {
        text = String(data)
      } catch {}
      const result: unknown = writeText.apply(this, arguments)
      try {
        Promise.resolve(result).then(
          () => report('writeText', text),
          () => {},
        )
      } catch {}
      return result
    }
  }
  if (proto && typeof proto.write === 'function') {
    const write = proto.write
    proto.write = function (this: unknown, items: readonly ClipboardItem[] | undefined) {
      const texts: Promise<string | undefined>[] = []
      try {
        for (const item of Array.from(items || [])) {
          if (!item || !Array.from(item.types || []).includes('text/plain')) continue
          texts.push(
            item
              .getType('text/plain')
              .then((blob) => blob.text())
              .catch(() => undefined),
          )
        }
      } catch {}
      const result: unknown = write.apply(this, arguments)
      try {
        Promise.resolve(result).then(
          () =>
            Promise.all(texts).then((all) => {
              for (const text of all) report('write', text)
            }),
          () => {},
        )
      } catch {}
      return result
    }
  }
  // A copy event is tracked from window's capture phase, which runs before any app handler can
  // stop propagation, and settled once dispatch is over: a prevented copy writes what the app
  // set (seen through setData), an unprevented one writes the selection taken at dispatch.
  type TextField = {
    tagName: unknown
    selectionStart: unknown
    selectionEnd: unknown
    value: string
  }
  let pending: { event: ClipboardEvent; selection: string; set: string | undefined } | null = null
  const selected = (event: ClipboardEvent) => {
    const candidates: unknown[] = [event.target, document.activeElement]
    for (const candidate of candidates) {
      const el = candidate as TextField | null | undefined
      if (!el || (el.tagName !== 'TEXTAREA' && el.tagName !== 'INPUT')) continue
      try {
        const start = el.selectionStart
        const end = el.selectionEnd
        if (typeof start === 'number' && typeof end === 'number' && end > start) {
          return el.value.slice(start, end)
        }
      } catch {}
    }
    const selection = document.getSelection()
    return selection ? selection.toString() : ''
  }
  const settle = () => {
    const copy = pending
    pending = null
    if (!copy) return
    if (!copy.event.defaultPrevented) return report('copy-event', copy.selection)
    if (copy.set !== undefined) return report('copy-event', copy.set)
    try {
      report(
        'copy-event',
        copy.event.clipboardData ? copy.event.clipboardData.getData('text/plain') : '',
      )
    } catch {}
  }
  const transfer: { setData?: unknown } | undefined =
    typeof DataTransfer === 'function' ? DataTransfer.prototype : undefined
  if (transfer && typeof transfer.setData === 'function') {
    const setData = transfer.setData
    transfer.setData = function (this: unknown, format: unknown, data: unknown) {
      if (
        pending &&
        this === pending.event.clipboardData &&
        /^text(\/plain)?$/i.test(String(format))
      ) {
        pending.set = String(data)
      }
      return setData.apply(this, arguments)
    }
  }
  window.addEventListener(
    'copy',
    (event) => {
      settle()
      pending = { event, selection: selected(event), set: undefined }
      setTimeout(settle, 0)
    },
    true,
  )
}
