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

// The pages of the cover test and the scroll that reaches a target: each logs the document's
// capture-phase pointer, mouse and click events as `<type> <target id or tag>`, and reads back the
// scroll offsets of the window and of its one scroller, if it has one.
const scrollPage = (style: string, body: string, changes: string): string =>
  html(
    `<style>${style}</style><script>
      window.__events = []
      const types = [
        'pointerover', 'pointermove', 'pointerdown', 'pointerup', 'mouseover', 'mousemove',
        'mousedown', 'mouseup', 'click',
      ]
      for (const type of types) {
        document.addEventListener(type, (event) => {
          window.__events.push(type + ' ' + (event.target.id || event.target.localName))
        }, { capture: true })
      }
      window.offsets = () => {
        const scroller = document.getElementById('scroller')
        return {
          window: [scrollX, scrollY],
          scroller: scroller ? [scroller.scrollLeft, scroller.scrollTop] : null,
        }
      }
      ${changes}
    </script>`,
    body,
  )

export interface ScrollPage {
  __events: string[]
  offsets: () => { window: [number, number]; scroller: [number, number] | null }
}

export interface CoverPage extends ScrollPage {
  coverTheView: () => void
}

// A "Go" button in the view with nothing on top; `coverTheView` puts a fixed alert over the whole
// view, which no scroll can move the button out from under.
export const COVER_PAGE = scrollPage(
  '',
  `<button id="go" type="button">Go</button>`,
  `window.coverTheView = () => {
    const cover = document.createElement('div')
    cover.id = 'cover'
    cover.setAttribute('role', 'alert')
    cover.setAttribute('aria-label', 'Session expired')
    cover.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.4)'
    document.body.append(cover)
  }`,
)

// A "Go" button below the fold, with a page taller than the view above and below it.
export const BELOW_THE_FOLD_PAGE = scrollPage(
  '.tall{height:1500px}',
  `<div class="tall"></div><button id="go" type="button">Go</button><div class="tall"></div>`,
  '',
)

// A "Go" button inside a scroller, below the scroller's own view; the window does not scroll.
export const SCROLLER_PAGE = scrollPage(
  '#scroller{height:200px;overflow:auto;border:1px solid}.tall{height:900px}',
  `<div id="scroller"><div class="tall"></div><button id="go" type="button">Go</button>`
    + `<div class="tall"></div></div>`,
  '',
)

export interface FixedHeaderPage extends ScrollPage {
  scrollUnderTheHeader: () => void
}

// A fixed header 90 px tall over a long page; `scrollUnderTheHeader` scrolls the window so the
// "Go" button sits behind the header, inside the view.
export const FIXED_HEADER_PAGE = scrollPage(
  '#header{position:fixed;top:0;left:0;right:0;height:90px;background:#246;z-index:5}'
    + '#go{display:block;height:30px}.gap{height:600px}.tall{height:1500px}',
  `<div id="header" role="banner" aria-label="Site header">Header</div><div class="gap"></div>`
    + `<button id="go" type="button">Go</button><div class="tall"></div>`,
  `window.scrollUnderTheHeader = () => {
    const go = document.getElementById('go')
    scrollTo(0, go.getBoundingClientRect().top + scrollY - 30)
  }`,
)

export interface ModalPage extends ScrollPage {
  openTheModal: () => void
}

// A "Go" button below the fold; `openTheModal` puts a fixed backdrop over the whole view that holds
// a dialog named "Confirm delete".
export const MODAL_PAGE = scrollPage(
  '.tall{height:1500px}',
  `<div class="tall"></div><button id="go" type="button">Go</button><div class="tall"></div>`,
  `window.openTheModal = () => {
    const backdrop = document.createElement('div')
    backdrop.id = 'backdrop'
    backdrop.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.4)'
    backdrop.innerHTML = '<div role="dialog" aria-modal="true" aria-label="Confirm delete" '
      + 'style="margin:200px auto;width:300px;background:#fff">Sure? <button>Yes</button></div>'
    document.body.append(backdrop)
  }`,
)
