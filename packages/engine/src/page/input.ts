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
export function watchForm(origin: Element, javaScript: boolean) {
  function box(button?: Element | null) {
    if (!button) return
    const { x, y, width, height } = button.getBoundingClientRect()
    return [x, y, width, height].map(Math.round).join()
  }
  const root = origin.getRootNode() as Document | ShadowRoot
  if (!javaScript) {
    // Page listeners do not run. Only use this button if Chromium observes a form navigation.
    if (!(origin instanceof HTMLButtonElement || origin instanceof HTMLInputElement) || !origin.form) return
    const button = origin.type === 'submit' || origin.type === 'image' ? origin
      : Array.from(root.querySelectorAll('button:default, input:default')).find(b =>
        (b instanceof HTMLButtonElement || b instanceof HTMLInputElement) && b.form === origin.form &&
        (b.type === 'submit' || b.type === 'image'))
    return { submitted: box(button) }
  }
  const { promise, resolve } = Promise.withResolvers<string | undefined>()
  function submit(event: Event) {
    if (event instanceof SubmitEvent) resolve(box(event.submitter))
  }
  root.addEventListener('submit', submit, true)
  return {
    submitted: promise,
    stop() {
      root.removeEventListener('submit', submit, true)
      resolve(undefined)
    },
  }
}
