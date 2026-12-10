// Pages for the tests of the check before each action: the page changes a target's state when the
// test calls it, and logs every pointer and mouse event its document receives.

const html = (head: string, body: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>body{margin:8px}</style>${head}</head><body>${body}</body></html>`

export interface PayPage {
  __events: string[]
  disablePay: () => void
  enablePay: () => void
}

// A "Pay" button, enabled, with the document's capture-phase pointerdown, mousedown, mouseup and
// click events logged by type.
export const PAY_PAGE = html(
  `<script>
    window.__events = []
    for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click']) {
      document.addEventListener(type, () => { window.__events.push(type) }, { capture: true })
    }
    window.disablePay = () => { document.getElementById('pay').disabled = true }
    window.enablePay = () => { document.getElementById('pay').disabled = false }
  </script>`,
  `<button id="pay" type="button">Pay</button>`,
)
