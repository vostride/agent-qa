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
  type Submission = { box?: string, earlier: string[] }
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
    return { submitted: { box: box(button), earlier: [] } }
  }
  const { promise, resolve } = Promise.withResolvers<Submission | undefined>()
  let latest: { box?: string, time: number } | undefined
  const resources: PerformanceEntry[] = []
  const requests = new PerformanceObserver(list => resources.push(...list.getEntries()))
  requests.observe({ type: 'resource' })
  function submit(event: Event) {
    if (event instanceof SubmitEvent) latest = { box: box(event.submitter), time: event.timeStamp }
  }
  // A handler can cancel one submission and submit a different button. Keep the last one
  // before navigation and exclude requests started earlier, such as an autosave on blur.
  function stop() {
    root.removeEventListener('submit', submit, true)
    globalThis.removeEventListener('beforeunload', stop, true)
    resources.push(...requests.takeRecords())
    requests.disconnect()
    if (!latest) return resolve(undefined)
    const { box, time } = latest
    const earlier = resources.filter(entry => entry.startTime < time && entry instanceof PerformanceResourceTiming &&
      (entry.initiatorType === 'fetch' || entry.initiatorType === 'xmlhttprequest')).map(entry => entry.name)
    resolve({ box, earlier })
  }
  root.addEventListener('submit', submit, true)
  globalThis.addEventListener('beforeunload', stop, true)
  return { submitted: promise, stop }
}
