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

// Keep a submit listener only for this input. A click can fail validation or open a dialog instead.
export function watchForm(control?: Element) {
  let active = document.activeElement
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement
  const origin = control ?? active
  if (!(origin instanceof HTMLButtonElement || origin instanceof HTMLInputElement)) return
  const form = origin.form
  if (!form) return
  let button: Element | undefined
  if (origin.type === 'submit' || origin.type === 'image') button = origin
  else if (!control) {
    const root = form.getRootNode() as Document | ShadowRoot
    button = Array.from(root.querySelectorAll('button:default, input:default')).find(b =>
      b instanceof HTMLButtonElement || b instanceof HTMLInputElement
        ? b.form === form && (b.type === 'submit' || b.type === 'image') : false)
  }
  if (!button) return
  const { x, y, width, height } = button.getBoundingClientRect()
  let submitted = false
  function submit(event: SubmitEvent) {
    if (event.target === form && event.submitter === button) submitted = true
  }
  globalThis.addEventListener('submit', submit, true)
  return {
    box: [x, y, width, height].map(Math.round).join(),
    stop() {
      globalThis.removeEventListener('submit', submit, true)
      return submitted
    },
  }
}
