// Hide framework-injected [data-agent-qa-internal] overlays from the snapshot (they would
// otherwise get ai-mode refs and pollute the state), then restore them. Each returns the main
// frame's generation, its `performance.timeOrigin` read through the prototype's getter, so the
// observe learns which document the snapshot between them was taken in.
export function hideAgentQaElements(): number | null {
  document.querySelectorAll<HTMLElement>('[data-agent-qa-internal]').forEach((el) => {
    el.style.display = 'none'
    el.setAttribute('aria-hidden', 'true')
  })
  const getter = Object.getOwnPropertyDescriptor(Performance.prototype, 'timeOrigin')?.get
  return getter ? getter.call(performance) : null
}

export function restoreAgentQaElements(): number | null {
  document.querySelectorAll<HTMLElement>('[data-agent-qa-internal]').forEach((el) => {
    el.style.display = ''
    el.removeAttribute('aria-hidden')
  })
  const getter = Object.getOwnPropertyDescriptor(Performance.prototype, 'timeOrigin')?.get
  return getter ? getter.call(performance) : null
}
