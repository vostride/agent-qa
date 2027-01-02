export function scrollPosition() {
  return scrollY
}

export function scrollPage(y: number) {
  scrollTo({ top: y, behavior: 'instant' })
}

export function focused() {
  let active = document.activeElement
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement
  return active ?? document.body
}

// A click can fail validation. A key handler can submit a different button than the default.
export function watchForm(origin: Element, submitted?: (box?: string) => void) {
  function box(button?: Element | null) {
    if (!button) return
    const { x, y, width, height } = button.getBoundingClientRect()
    return [x, y, width, height].map(Math.round).join()
  }
  const root = origin.getRootNode() as Document | ShadowRoot
  if (!submitted) {
    // Page listeners do not run. Only use this button if Chromium observes a form navigation.
    if (!(origin instanceof HTMLButtonElement || origin instanceof HTMLInputElement) || !origin.form) return
    const button = origin.type === 'submit' || origin.type === 'image' ? origin
      : Array.from(root.querySelectorAll('button:default, input:default')).find(b =>
        (b instanceof HTMLButtonElement || b instanceof HTMLInputElement) && b.form === origin.form &&
        (b.type === 'submit' || b.type === 'image'))
    return { box: box(button) }
  }
  // Listen before document handlers can send the request. A shadow form's
  // submit event stays inside its own root.
  const target = root instanceof ShadowRoot ? root : globalThis
  const submit = (event: Event) => {
    if (event instanceof SubmitEvent) submitted(box(event.submitter))
  }
  function stop() {
    target.removeEventListener('submit', submit, true)
    globalThis.removeEventListener('beforeunload', stop, true)
  }
  target.addEventListener('submit', submit, true)
  globalThis.addEventListener('beforeunload', stop, true)
  return { stop }
}

// A busy page hears of a press late, but knows when it was. At the window even a button that is off or covered doesn't hide it.
export function watchPresses(_: Element, pressed: (time: number) => void) {
  function press({ isTrusted, timeStamp }: Event) {
    if (isTrusted) pressed(timeStamp)
  }
  globalThis.addEventListener('pointerdown', press, true)
  return { stop() { globalThis.removeEventListener('pointerdown', press, true) } }
}
