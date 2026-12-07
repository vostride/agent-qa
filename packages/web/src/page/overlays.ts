// Hide framework-injected [data-agent-qa-internal] overlays from the snapshot (they would
// otherwise get ai-mode refs and pollute the state), then restore them.
export function hideAgentQaElements() {
  document.querySelectorAll<HTMLElement>('[data-agent-qa-internal]').forEach((el) => {
    el.style.display = 'none'
    el.setAttribute('aria-hidden', 'true')
  })
}

export function restoreAgentQaElements() {
  document.querySelectorAll<HTMLElement>('[data-agent-qa-internal]').forEach((el) => {
    el.style.display = ''
    el.removeAttribute('aria-hidden')
  })
}
