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

export interface SendPage {
  __events: string[]
  hideByDisplay: () => void
  hidePanel: () => void
  shrinkToZero: () => void
  makePanelInert: () => void
  disableSend: () => void
  fadeSend: () => void
}

// A "Send" button inside a panel, with the document's capture-phase pointer, mouse and click
// events logged by type, and one function for each change a test makes to the button or its panel.
export const SEND_PAGE = html(
  `<script>
    window.__events = []
    const types = [
      'pointerover', 'pointermove', 'pointerdown', 'pointerup', 'mouseover', 'mousemove',
      'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu',
    ]
    for (const type of types) {
      document.addEventListener(type, () => { window.__events.push(type) }, { capture: true })
    }
    const send = () => document.getElementById('send')
    const panel = () => document.getElementById('panel')
    window.hideByDisplay = () => { send().style.display = 'none' }
    window.hidePanel = () => { panel().style.visibility = 'hidden' }
    window.shrinkToZero = () => {
      Object.assign(send().style, {
        width: '0', height: '0', padding: '0', border: '0', overflow: 'hidden',
      })
    }
    window.makePanelInert = () => { panel().inert = true }
    window.disableSend = () => { send().disabled = true }
    window.fadeSend = () => { send().style.opacity = '0' }
  </script>`,
  `<div id="panel"><button id="send" type="button">Send</button></div>`,
)
