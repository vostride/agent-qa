// Pages for the tests of the check before each action: the page changes a target's state when the
// test calls it, and logs every pointer and mouse event its document receives.

import { createServer } from 'node:http'
import type { ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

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

export interface MovingPage {
  __events: string[]
  __buttonEvents: string[]
  startMoving: () => void
  stopMoving: () => void
}

// A "Go" button the page moves by a few pixels on every animation frame from `startMoving` until
// `stopMoving`, so the middle of its box is always on it, with the document's capture-phase
// pointerdown, mousedown, mouseup and click events logged by type. The button's own listeners log
// its pointerdown, mousedown, pointerup, mouseup and click as `<type> <defaultPrevented>`.
export const MOVING_PAGE = html(
  `<style>#go{position:absolute;left:8px;top:8px}</style><script>
    window.__events = []
    for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click']) {
      document.addEventListener(type, () => { window.__events.push(type) }, { capture: true })
    }
    let moving = false
    let frame = 0
    const step = () => {
      if (!moving) return
      frame += 1
      document.getElementById('go').style.left = (frame % 2 === 0 ? 8 : 12) + 'px'
      requestAnimationFrame(step)
    }
    window.startMoving = () => {
      if (moving) return
      moving = true
      requestAnimationFrame(step)
    }
    window.stopMoving = () => { moving = false }
  </script>`,
  `<button id="go" type="button">Go</button><script>
    window.__buttonEvents = []
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      document.getElementById('go').addEventListener(type, (event) => {
        window.__buttonEvents.push(type + ' ' + event.defaultPrevented)
      })
    }
  </script>`,
)

export interface HeldPage {
  __events: string[]
  writeAgain: () => void
}

export interface HeldFrameHostPage {
  writeFrameAgain: () => void
}

// A "Go" button whose click listener, and a "Note" field whose focus listener, hold the page in a
// synchronous request to `/hold` on the page's own server until the test answers it, with the
// document's capture-phase pointerdown, mousedown, mouseup and click events logged by type.
// `writeAgain` opens the document again and writes the page's own markup back, so its scripts run
// again in the same window; its declarations can be made twice.
const HELD_HANDLER_PAGE = html(
  `<script>
    window.__events = []
    for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click']) {
      document.addEventListener(type, () => { window.__events.push(type) }, { capture: true })
    }
    function hold() {
      const request = new XMLHttpRequest()
      request.open('GET', '/hold', false)
      request.send()
    }
    window.writeAgain = () => {
      const request = new XMLHttpRequest()
      request.open('GET', '/', false)
      request.send()
      document.open()
      document.write(request.responseText)
      document.close()
    }
  </script>`,
  `<button id="go" type="button">Go</button> <label>Note <input id="note"></label><script>
    document.getElementById('go').addEventListener('click', hold)
    document.getElementById('note').addEventListener('focus', hold)
  </script>`,
)

// The held-handler page in an iframe; `writeFrameAgain` opens the iframe's document again from
// this document and writes the held page's markup into it, as an editor or a preview pane does.
const HELD_FRAME_HOST_PAGE = html(
  `<script>
    window.writeFrameAgain = () => {
      const request = new XMLHttpRequest()
      request.open('GET', '/', false)
      request.send()
      const framed = document.getElementById('held').contentDocument
      framed.open()
      framed.write(request.responseText)
      framed.close()
    }
  </script>`,
  `<iframe id="held" title="Held" src="/" style="width:600px;height:200px"></iframe>`,
)

export interface HeldHandlerPage {
  url: string
  // The held page inside an iframe of a host page on the same server.
  frameHostUrl: string
  // Resolves once a handler has started: its request reached the server. A page inside a handler
  // answers no page call, so the test learns of it here.
  handlerEntered(): Promise<void>
  // Answers every request a handler holds, so the handler returns.
  releaseHandler(): void
  close(): Promise<void>
}

// The held-handler page on a loopback server of its own, which keeps each `/hold` request open
// until the test releases it.
export async function startHeldHandlerPage(): Promise<HeldHandlerPage> {
  const held: ServerResponse[] = []
  let entered = (): void => undefined
  const enteredOnce = new Promise<void>((resolve) => { entered = resolve })
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]
    if (path === '/hold') {
      held.push(res)
      entered()
      return
    }
    const pages: Record<string, string> = {
      '/': HELD_HANDLER_PAGE,
      '/frame-host': HELD_FRAME_HOST_PAGE,
    }
    const body = Object.hasOwn(pages, path) ? pages[path] : undefined
    res.writeHead(body === undefined ? 404 : 200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    res.end(body ?? 'not found')
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${String(port)}/`,
    frameHostUrl: `http://127.0.0.1:${String(port)}/frame-host`,
    handlerEntered: () => enteredOnce,
    releaseHandler: () => {
      for (const res of held.splice(0)) {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' })
        res.end('released')
      }
    },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => { resolve() })
    }),
  }
}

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
// capture-phase pointer, mouse and click events as `<type> <target id or tag>`, naming the
// innermost target through open shadow roots, and reads back the scroll offsets of the window and
// of its one scroller, if it has one.
const scrollPage = (style: string, body: string, changes: string): string =>
  html(
    `<style>${style}</style><script>
      window.__events = []
      const types = [
        'pointerover', 'pointermove', 'pointerdown', 'pointerup', 'mouseover', 'mousemove',
        'mousedown', 'mouseup', 'click', 'dblclick',
      ]
      for (const type of types) {
        document.addEventListener(type, (event) => {
          const target = event.composedPath()[0]
          window.__events.push(type + ' ' + (target.id || target.localName))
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
  coverWith: (role: string, label: string) => void
  coverWithTag: (tag: string) => void
}

// An element of the tag given, with no role, no label and no text, over the whole view of the
// document that runs it.
const COVER_WITH_TAG = `const coverWithTag = (tag) => {
      const cover = document.createElement(tag)
      cover.style.cssText = 'display:block;position:fixed;inset:0;background:rgba(0,0,0,.4)'
      document.body.append(cover)
    }`

// A "Go" button in the view with nothing on top; `coverTheView` puts a fixed alert named "Session
// expired" over the whole view, which no scroll can move the button out from under, `coverWith`
// puts the same cover there with the role and the label it is handed, and `coverWithTag` puts
// there an element of the tag it is handed.
export const COVER_PAGE = scrollPage(
  '',
  `<button id="go" type="button">Go</button>`,
  `window.coverWith = (role, label) => {
    const cover = document.createElement('div')
    cover.id = 'cover'
    cover.setAttribute('role', role)
    cover.setAttribute('aria-label', label)
    cover.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.4)'
    document.body.append(cover)
  }
  window.coverTheView = () => { window.coverWith('alert', 'Session expired') }
  ${COVER_WITH_TAG}
  window.coverWithTag = coverWithTag`,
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

export interface LabelPage extends ScrollPage {
  coverWithTheLabel: () => void
}

// A checkbox inside its own label "Agree"; `coverWithTheLabel` shows the label's styled box over
// the checkbox, as a custom checkbox does.
export const CHECKBOX_LABEL_PAGE = scrollPage(
  'label{position:relative;display:inline-block;padding-left:30px}'
    + '#agree{position:absolute;left:0;top:0;width:20px;height:20px;margin:0}'
    + '#box{position:absolute;left:0;top:0;width:20px;height:20px;background:#ccc;display:none}',
  `<label id="agree-label">Agree <input id="agree" type="checkbox"><span id="box"></span></label>`,
  `window.coverWithTheLabel = () => { document.getElementById('box').style.display = 'block' }`,
)

// A field named "Email" by a label above it that names it with `for`; `coverWithTheLabel` lays the
// label over the field, as a floating label does.
export const FIELD_LABEL_PAGE = scrollPage(
  '#wrap{position:relative;width:240px}#email{width:240px;height:40px;box-sizing:border-box}',
  `<div id="wrap"><label id="email-label" for="email">Email</label><input id="email"></div>`,
  `window.coverWithTheLabel = () => {
    Object.assign(document.getElementById('email-label').style, {
      position: 'absolute', left: '0', bottom: '0', width: '240px', height: '40px',
    })
  }`,
)

// A "Go" button whose middle is its own inner text box.
export const INSIDE_TARGET_PAGE = scrollPage(
  '#go{padding:20px}#go-text{display:block;width:80px;height:30px;background:#9cf}',
  `<button id="go" type="button"><span id="go-text">Go</span></button>`,
  '',
)

// A "Go" button inside an open shadow root.
export const SHADOW_ROOT_PAGE = scrollPage(
  '',
  `<div id="host"></div><script>
    document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML =
      '<button id="go" type="button">Go</button>'
  </script>`,
  '',
)

// A "Go" button slotted into an open shadow root that draws a padded box around it.
export const SLOTTED_PAGE = scrollPage(
  '',
  `<div id="host"><button id="go" type="button">Go</button></div><script>
    document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML =
      '<div style="padding:10px;border:1px solid"><slot></slot></div>'
  </script>`,
  '',
)

export interface OverlayPage extends ScrollPage {
  showTheOverlay: () => void
}

// A "Go" button; `showTheOverlay` puts an element of agent-qa's own over the whole view, marked
// `data-agent-qa-internal` and taking no pointer input, as agent-qa's overlays must.
export const OVERLAY_PAGE = scrollPage(
  '',
  `<button id="go" type="button">Go</button>`,
  `window.showTheOverlay = () => {
    const overlay = document.createElement('div')
    overlay.id = 'overlay'
    overlay.setAttribute('data-agent-qa-internal', '')
    overlay.style.cssText = 'position:fixed;inset:0;pointer-events:none;background:rgba(0,0,0,.2)'
    document.body.append(overlay)
  }`,
)

export interface OffsetPage extends ScrollPage {
  coverTheMiddle: () => void
}

const OFFSET_BUTTON_STYLE = '#go{width:300px;height:200px;border:10px solid #999}'

const COVER_THE_MIDDLE = `window.coverTheMiddle = () => {
    const panel = document.createElement('div')
    panel.id = 'panel'
    panel.setAttribute('role', 'complementary')
    panel.setAttribute('aria-label', 'Side panel')
    panel.style.cssText =
      'position:absolute;left:150px;top:100px;width:400px;height:300px;background:#333'
    document.body.append(panel)
  }`

// A large "Go" button; `coverTheMiddle` lays a side panel over its middle and leaves the corner of
// its padding box free.
export const OFFSET_PAGE = scrollPage(
  OFFSET_BUTTON_STYLE,
  `<button id="go" type="button">Go</button>`,
  COVER_THE_MIDDLE,
)

// The same large "Go" button inside an open shadow root, and the same panel over its middle.
export const SHADOW_OFFSET_PAGE = scrollPage(
  '',
  `<div id="host"></div><script>
    document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML =
      '<style>${OFFSET_BUTTON_STYLE}</style><button id="go" type="button">Go</button>'
  </script>`,
  COVER_THE_MIDDLE,
)

export interface LargeButtonPage extends ScrollPage {
  __hits: string[]
}

// A "Go" button with no border and no padding, of the size given, whose own listeners log every
// double click and context menu it receives as `<type> <offsetX>,<offsetY>`, inside the layout
// given, if any: `open` and `close` wrap the button.
const LOG_BUTTON_HITS = `window.__hits = []
      for (const type of ['dblclick', 'contextmenu']) {
        document.getElementById('go').addEventListener(type, (event) => {
          window.__hits.push(
            type + ' ' + Math.round(event.offsetX) + ',' + Math.round(event.offsetY),
          )
        })
      }`

const largeButtonPage = (
  width: number,
  height: number,
  layout = { style: '', open: '', close: '' },
): string =>
  scrollPage(
    `#go{width:${String(width)}px;height:${String(height)}px;border:0;padding:0}${layout.style}`,
    `${layout.open}<button id="go" type="button">Go</button>${layout.close}<script>
      ${LOG_BUTTON_HITS}
    </script>`,
    '',
  )

// In a view 1280 by 720: shown from y 0 to 720 aligned to the start, 1140 to 1860 centred and
// 2280 to 3000 aligned to the end.
export const TALL_BUTTON_PAGE = largeButtonPage(600, 3000)

// In a view 1280 by 720: shown from x 0 to 1280 aligned to the start, 1360 to 2640 centred and
// 2720 to 4000 aligned to the end.
export const WIDE_BUTTON_PAGE = largeButtonPage(4000, 200)

const PANE_BARS_STYLE = 'body{margin:0}#header{height:100px;background:#246}'
  + '#scroller{height:500px;overflow:auto}#footer{height:120px;background:#642}'

const PANE_HEADER = '<div id="header" role="banner" aria-label="Site header">Header</div>'

const PANE_FOOTER = '<div id="footer" role="contentinfo" aria-label="Site footer">Footer</div>'

// A 600 by 3 000 button in a pane 500 px tall with its own scroll, between a header 100 px tall
// and a footer 120 px tall, which fill a view 720 px tall. The pane shows the button from y 0 to
// 500 as it stands and aligned to the start, 1 250 to 1 750 centred and 2 500 to 3 000 aligned to
// the end.
export const TALL_PANE_PAGE = largeButtonPage(600, 3000, {
  style: `${PANE_BARS_STYLE}#go{display:block}`,
  open: `${PANE_HEADER}<div id="scroller">`,
  close: `</div>${PANE_FOOTER}`,
})

// A 4 000 by 200 button in a pane 1 080 px wide with its own scroll, beside a side bar 200 px wide,
// which fill a view 1 280 px wide. The pane shows the button from x 0 to 1 080 as it stands and
// aligned to the start, 1 460 to 2 540 centred and 2 920 to 4 000 aligned to the end.
export const WIDE_PANE_PAGE = largeButtonPage(4000, 200, {
  style: 'body{margin:0;display:flex}#side{width:200px;flex:none;background:#246}'
    + '#scroller{width:1080px;flex:none;overflow:auto}#go{display:block}',
  open: '<div id="side" role="navigation" aria-label="Side bar">Side bar</div><div id="scroller">',
  close: '</div>',
})

export interface BareCoverPage extends ScrollPage {
  coverWithText: () => void
  coverWithNothing: () => void
  coverWithHiddenParts: () => void
}

// A "Go" button; `coverWithText` puts a fixed cover over the whole view that holds only the text
// "Loading your account", and `coverWithNothing` one that holds nothing. `coverWithHiddenParts`
// puts one there that shows the same text and also holds a child with `display: none`, a script
// and a style with text, and, in its far corner away from the button, a textarea with default
// text and a typed value and an input with a value. No cover has a role, a name or a dialog.
export const BARE_COVER_PAGE = scrollPage(
  '.cover{position:fixed;inset:0;background:rgba(0,0,0,.4)}',
  `<button id="go" type="button">Go</button>`,
  `const cover = (text) => {
    const el = document.createElement('div')
    el.className = 'cover'
    el.textContent = text
    document.body.append(el)
    return el
  }
  window.coverWithText = () => { cover('Loading your account') }
  window.coverWithNothing = () => { cover('') }
  window.coverWithHiddenParts = () => {
    const el = cover('Loading your account')
    el.insertAdjacentHTML('beforeend', '<span style="display:none">Account number 4417</span>'
      + '<script>var draftKey = "script text"<' + '/script><style>.unused{color:red}</style>'
      + '<div style="position:absolute;right:0;bottom:0">'
      + '<textarea id="draft">Default draft</textarea><input id="code" value="Field value"></div>')
    document.getElementById('draft').value = 'Typed draft'
  }`,
)

// A "Go" button 200 px tall below the fold, between a fixed header and a fixed footer whose gap
// is less than twice the button's height, so that centred in the view its middle is under the
// taller bar.
const barsPage = (header: number, footer: number): string =>
  scrollPage(
    `#header{position:fixed;top:0;left:0;right:0;height:${String(header)}px;background:#246}`
      + `#footer{position:fixed;bottom:0;left:0;right:0;height:${String(footer)}px;background:#642}`
      + '#go{display:block;height:200px}.tall{height:1500px}',
    '<div id="header" role="banner" aria-label="Site header">Header</div><div class="tall"></div>'
      + '<button id="go" type="button">Go</button><div class="tall"></div>'
      + '<div id="footer" role="region" aria-label="Cookie banner">Cookies</div>',
    '',
  )

// In a view 720 px tall: a header of 400 px and a footer of 60 px, where only the end alignment
// leaves the button's middle clear.
export const TALL_HEADER_PAGE = barsPage(400, 60)

// In a view 720 px tall: a header of 60 px and a footer of 400 px, where only the start alignment
// leaves the button's middle clear.
export const TALL_FOOTER_PAGE = barsPage(60, 400)

// The pages of the text-entry check: each logs the document's capture-phase keyboard, input, paste,
// focus, pointer and mouse events as `<type> <target id or tag>`, reads back every field's value
// and the window's scroll offsets, and holds one function per change a test makes.
const entryPage = (style: string, body: string, changes: string): string =>
  html(
    `<style>${style}</style><script>
      window.__events = []
      const types = [
        'keydown', 'keyup', 'beforeinput', 'input', 'change', 'paste', 'focusin',
        'pointerover', 'pointermove', 'pointerdown', 'pointerup', 'mouseover', 'mousemove',
        'mousedown', 'mouseup', 'click',
      ]
      for (const type of types) {
        document.addEventListener(type, (event) => {
          const target = event.composedPath()[0]
          window.__events.push(type + ' ' + (target.id || target.localName))
        }, { capture: true })
      }
      window.clearLog = () => { window.__events.length = 0 }
      window.values = () => Object.fromEntries(
        [...document.querySelectorAll('input, textarea, select')].map((field) => [field.id, field.value]),
      )
      window.offsets = () => [scrollX, scrollY]
      ${changes}
    </script>`,
    body,
  )

export interface EntryPage {
  __events: string[]
  clearLog: () => void
  values: () => Record<string, string>
  offsets: () => [number, number]
}

export interface FormPage extends EntryPage {
  openTheNativeDialog: () => void
  openTheAriaDialog: () => void
  openTheSecondAriaDialog: () => void
  makeTheAppInert: () => void
  disable: (id: string) => void
  hide: (id: string) => void
  focusOn: (id: string) => void
}

// A form with a "Background name" field holding "Ada", a "Background colour" select on "Red", a
// read-only "Order id" field and a "Shipping" select on "Standard" that carries `readonly`, with a
// native dialog "Edit profile" that holds an "Inside name" field, and an `aria-modal` dialog that
// is never shown. `openTheNativeDialog` shows the native one as a modal; `openTheAriaDialog` puts
// a backdrop over the whole view and an `aria-modal` dialog "Edit profile" beside the form;
// `openTheSecondAriaDialog` then appends a second backdrop and an `aria-modal` dialog "Confirm
// discard" over both; `makeTheAppInert` makes the form's container inert. `disable`, `hide` and
// `focusOn` disable a control by its id, give it `display: none` or give it focus.
export const FORM_PAGE = entryPage(
  '',
  `<div id="app">
    <p><label>Background name <input id="bg" value="Ada"></label></p>
    <p><label>Background colour <select id="bgsel"><option>Red</option><option>Blue</option></select></label></p>
    <p><label>Order id <input id="ro" value="A-1" readonly></label></p>
    <p><label>Shipping <select id="ship" readonly><option>Standard</option><option>Express</option></select></label></p>
  </div>
  <dialog id="dlg" aria-label="Edit profile"><label>Inside name <input id="inside" value=""></label></dialog>
  <div role="dialog" aria-modal="true" aria-label="Hidden settings" style="display:none">
    <label>Hidden name <input id="hidden-name" value=""></label>
  </div>`,
  `window.openTheNativeDialog = () => { document.getElementById('dlg').showModal() }
  window.openTheAriaDialog = () => {
    const layer = document.createElement('div')
    layer.innerHTML = '<div id="backdrop" style="position:fixed;inset:0;background:rgba(0,0,0,.4)"></div>'
      + '<div role="dialog" aria-modal="true" aria-label="Edit profile" '
      + 'style="position:fixed;left:400px;top:120px;width:420px;height:260px;background:#fff">'
      + '<label>Dialog name <input id="dialog-name" value=""></label></div>'
    document.body.append(layer)
  }
  window.openTheSecondAriaDialog = () => {
    const layer = document.createElement('div')
    layer.innerHTML = '<div id="second-backdrop" style="position:fixed;inset:0;background:rgba(0,0,0,.4)"></div>'
      + '<div role="dialog" aria-modal="true" aria-label="Confirm discard" '
      + 'style="position:fixed;left:40px;top:420px;width:300px;height:120px;background:#fff">'
      + '<button type="button">Discard</button></div>'
    document.body.append(layer)
  }
  window.makeTheAppInert = () => { document.getElementById('app').inert = true }
  window.disable = (id) => { document.getElementById(id).disabled = true }
  window.hide = (id) => { document.getElementById(id).style.display = 'none' }
  window.focusOn = (id) => { document.getElementById(id).focus() }`,
)

export interface StackedModalsPage extends EntryPage {
  openTheFirst: () => void
  openTheSecond: () => void
}

// Two native dialogs: "Edit profile" holds a "Background name" field holding "Ada", and
// "Discard changes?" holds an "Inside name" field; each opens as a modal over what is open.
export const STACKED_MODALS_PAGE = entryPage(
  '',
  `<dialog id="first" aria-label="Edit profile"><label>Background name <input id="bg" value="Ada"></label></dialog>
  <dialog id="second" aria-label="Discard changes?"><label>Inside name <input id="inside" value=""></label></dialog>`,
  `window.openTheFirst = () => { document.getElementById('first').showModal() }
  window.openTheSecond = () => { document.getElementById('second').showModal() }`,
)

// A "Note" field, a "Memo" field holding "abc", a "Size" select on "Small" and a "Total due"
// heading below the fold, with a page taller than the view above and below them.
export const FIELD_BELOW_THE_FOLD_PAGE = entryPage(
  '.tall{height:1500px}',
  `<div class="tall"></div><label>Note <input id="note" value=""></label>
  <label>Memo <input id="memo" value="abc"></label>
  <label>Size <select id="size"><option>Small</option><option>Large</option></select></label>
  <h2>Total due</h2><div class="tall"></div>`,
  '',
)

export interface ModalBelowTheFoldPage extends EntryPage {
  openTheNativeDialog: () => void
  openTheAriaDialog: () => void
}

// A "Note" field below the fold, with a native dialog "Edit profile" that holds an "Inside name"
// field. `openTheNativeDialog` shows that dialog as a modal; `openTheAriaDialog` puts a backdrop
// over the whole view and an `aria-modal` dialog "Edit profile" in it.
export const FIELD_BELOW_THE_FOLD_AND_A_MODAL_PAGE = entryPage(
  '.tall{height:1500px}',
  `<div class="tall"></div><label>Note <input id="note" value=""></label><div class="tall"></div>
  <dialog id="dlg" aria-label="Edit profile"><label>Inside name <input id="inside" value=""></label></dialog>`,
  `window.openTheNativeDialog = () => { document.getElementById('dlg').showModal() }
  window.openTheAriaDialog = () => {
    const layer = document.createElement('div')
    layer.innerHTML = '<div style="position:fixed;inset:0;background:rgba(0,0,0,.4)"></div>'
      + '<div role="dialog" aria-modal="true" aria-label="Edit profile" '
      + 'style="position:fixed;left:400px;top:120px;width:420px;height:260px;background:#fff">'
      + '<label>Dialog name <input id="dialog-name" value=""></label></div>'
    document.body.append(layer)
  }`,
)

// Four fields each holding "abc": a plain "Plain" input, a "Notes" textarea, a "Middle" input whose
// caret was left after its first character, and an "Email" input whose own label lies over the
// whole of it.
export const APPEND_PAGE = entryPage(
  '',
  `<p><label>Plain <input id="plain" value="abc"></label></p>
  <p><label>Notes <textarea id="notes">abc</textarea></label></p>
  <p><label>Middle <input id="middle" value="abc"></label></p>
  <div style="position:relative;width:260px"><input id="email" value="abc" style="width:260px;height:48px;box-sizing:border-box">
    <label for="email" style="position:absolute;left:0;top:0;width:260px;height:48px">Email</label></div>
  <script>
    const middle = document.getElementById('middle')
    middle.focus()
    middle.setSelectionRange(1, 1)
    middle.blur()
  </script>`,
  '',
)

// A "Background name" field behind an `aria-modal` dialog "Edit profile" over a backdrop, and a
// popup the dialog opened, rendered at the end of the body outside the dialog's own subtree and
// above the backdrop, that holds a "Search options" field.
export const POPUP_PAGE = entryPage(
  '',
  `<div id="app"><p><label>Background name <input id="bg" value="Ada"></label></p></div>
  <div id="backdrop" style="position:fixed;inset:0;background:rgba(0,0,0,.4)"></div>
  <div role="dialog" aria-modal="true" aria-label="Edit profile" style="position:fixed;left:200px;top:120px;width:420px;height:260px;background:#fff;padding:16px">
    <label>Inside name <input id="inside" value=""></label>
    <button type="button" aria-haspopup="dialog" aria-expanded="true">Pick</button></div>
  <div role="dialog" aria-label="Options" style="position:fixed;left:240px;top:200px;width:260px;height:120px;background:#ffe;border:1px solid #999;z-index:50">
    <label>Search options <input id="popup" value=""></label></div>`,
  '',
)

// An "Email address" field whose floating label lies over the whole of it and takes pointer events.
export const FLOATING_LABEL_PAGE = entryPage(
  '',
  `<div style="position:relative;width:260px;margin:20px"><input id="email" placeholder=" " style="width:260px;height:48px;box-sizing:border-box;padding-top:18px">
    <label for="email" style="position:absolute;left:0;top:0;width:260px;height:48px;line-height:48px;padding-left:12px;box-sizing:border-box">Email address</label></div>`,
  '',
)

// A transparent "One-time code" input laid over the styled boxes that draw its digits.
export const ONE_TIME_CODE_PAGE = entryPage(
  '',
  `<div style="position:relative;width:200px;height:48px;margin:20px"><div style="display:flex;gap:8px"><span style="width:40px;height:48px;border:1px solid">1</span><span style="width:40px;height:48px;border:1px solid"></span></div>
    <input id="code" aria-label="One-time code" style="position:absolute;inset:0;width:100%;height:100%;opacity:0;border:0;padding:0"></div>`,
  '',
)

// A native "Hidden value" input clipped to one pixel behind the custom control that stands for it.
export const CLIPPED_INPUT_PAGE = entryPage(
  '',
  `<div style="position:relative;margin:20px"><div style="width:200px;height:40px;border:1px solid;background:#eee">Custom control</div>
    <input id="hidden-value" aria-label="Hidden value" style="position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);border:0"></div>`,
  '',
)

// A native "Colour" select on "Red", clipped to one pixel behind the button that stands for it.
export const CLIPPED_SELECT_PAGE = entryPage(
  '',
  `<div style="position:relative;margin:20px"><button type="button" aria-haspopup="listbox">Red</button>
    <select id="colour" aria-label="Colour" tabindex="-1" style="position:absolute;border:0;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap"><option>Red</option><option>Blue</option></select></div>`,
  '',
)

// A "Background name" field holding "Ada" under a fixed toast "Saved".
export const TOAST_PAGE = entryPage(
  '',
  `<div id="app" style="position:fixed;left:10px;top:10px"><label>Background name <input id="bg" value="Ada"></label></div>
  <div role="status" style="position:fixed;left:0;top:0;width:500px;height:120px;background:#333;color:#fff">Saved</div>`,
  '',
)

// The pages of the row checks log each click in `__clicks` and hold one function per change a
// test makes. No page changes by a timer of its own.
interface RowsPage {
  __clicks: string[]
}

export interface TimerRowsPage extends RowsPage {
  tick: () => void
}

const TIMER_ROWS = ['Build api', 'Build web', 'Deploy docs']

// Three rows "Build api", "Build web" and "Deploy docs", each with a timer at 00:00:01 and a
// button that logs its row's name and timer as they are when it is clicked. `tick` moves every
// timer on by one second.
const timerRowsPage = (row: (name: string) => string): string =>
  html(
    `<script>
      window.__clicks = []
      let seconds = 1
      window.tick = () => {
        seconds++
        for (const timer of document.querySelectorAll('.timer')) {
          timer.textContent = '00:00:' + String(seconds).padStart(2, '0')
        }
      }
      window.logRow = (button) => {
        const row = button.closest('li')
        window.__clicks.push(
          row.querySelector('.name').textContent + ' ' + row.querySelector('.timer').textContent,
        )
      }
    </script>`,
    `<ul>${TIMER_ROWS.map(row).join('')}</ul>`,
  )

// The timer rows with a "Stop" button beside each timer.
export const TIMER_ROWS_PAGE = timerRowsPage((name) =>
  `<li><span class="name">${name}</span> <span class="timer">00:00:01</span> <button type="button" onclick="logRow(this)">Stop</button></li>`)

// The timer rows with the timer inside a "Lap" button, so the button's own name ticks with it.
export const LAP_ROWS_PAGE = timerRowsPage((name) =>
  `<li><span class="name">${name}</span> <button type="button" onclick="logRow(this)">Lap <span class="timer">00:00:01</span></button></li>`)

export interface InvoiceRowsPage extends RowsPage {
  recycle: () => void
}

// Two rows "Invoice 947" and "Invoice 948", each due, with a "Pay" button that logs the invoice its
// row shows when it is clicked. `recycle` shows invoice 946 in the first row, under the same nodes.
export const INVOICE_ROWS_PAGE = html(
  `<script>
    window.__clicks = []
    window.recycle = () => { document.querySelector('.invoice').textContent = 'Invoice 946' }
  </script>`,
  `<ul>${['Invoice 947', 'Invoice 948'].map((invoice) =>
    `<li><span class="invoice">${invoice}</span> <span>due</span> <button type="button" onclick="window.__clicks.push(this.closest('li').querySelector('.invoice').textContent)">Pay</button></li>`).join('')}</ul>`,
)

export interface DraftRowsPage extends RowsPage {
  reorder: () => void
  rerender: () => void
}

const draftRow = (node: number): string =>
  `<li><span>Draft</span> <span>new</span> <button type="button" onclick="window.__clicks.push('draft-${String(node)}')">Edit</button></li>`

// Three identical rows "Draft new", each with an "Edit" button that logs the node it was created
// as, draft-1 to draft-3. `reorder` moves the first row's node to the end and keeps it; `rerender`
// replaces every row with a new node, draft-6 to draft-4 in that order.
export const DRAFT_ROWS_PAGE = html(
  `<script>
    window.__clicks = []
    window.reorder = () => {
      const list = document.getElementById('drafts')
      list.append(list.firstElementChild)
    }
    window.rerender = () => {
      document.getElementById('drafts').innerHTML = ${JSON.stringify([6, 5, 4].map(draftRow).join(''))}
    }
  </script>`,
  `<ul id="drafts">${[1, 2, 3].map(draftRow).join('')}</ul>`,
)

// Every document of the frame pages logs its own capture-phase pointer, mouse and click events as
// `<type> <target id or tag>`.
const LOG_EVENTS = `window.__events = []
    const logged = [
      'pointerover', 'pointermove', 'pointerdown', 'pointerup', 'mouseover', 'mousemove',
      'mousedown', 'mouseup', 'click', 'dblclick',
    ]
    for (const type of logged) {
      document.addEventListener(type, (event) => {
        const target = event.composedPath()[0]
        window.__events.push(type + ' ' + (target.id || target.localName))
      }, { capture: true })
    }`

// A dialog over the whole view of the document that runs it, which no scroll moves anything out
// from under.
const COVER_THE_FRAME = `window.coverTheFrame = () => {
      const cover = document.createElement('div')
      cover.id = 'consent'
      cover.setAttribute('role', 'dialog')
      cover.setAttribute('aria-label', 'Cookie consent')
      cover.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.4)'
      document.body.append(cover)
    }`

// The document inside an iframe: a "Pay" button in the row "Invoice 7" and a "Note" field, below
// 600 px of space when `tall`, so that an iframe 300 px tall must scroll to show them.
const framePayPage = (title: string, tall: boolean): string =>
  html(
    `<title>${title}</title><script>${LOG_EVENTS}
    window.disablePay = () => { document.getElementById('pay').disabled = true }
    window.renamePay = () => { document.getElementById('pay').textContent = 'Pay now' }
    window.renameRow = () => { document.getElementById('invoice').textContent = 'Invoice 8' }
  </script>`,
    `${tall ? '<div style="height:600px"></div>' : ''}<ul><li><span id="invoice">Invoice 7</span>
    <button id="pay" type="button">Pay</button></li></ul>
  <input id="note" type="text" aria-label="Note">`,
  )

export interface FrameHostPage {
  __events: string[]
  loadInner: (path: string) => void
  // Calls one of the inner document's functions.
  innerCall: (name: 'disablePay' | 'renamePay' | 'renameRow') => void
  innerEvents: () => string[]
  offsets: () => { host: [number, number]; frame: [number, number] }
  coverTheFrame: () => void
  coverTheFrameWithTag: (tag: string) => void
}

// A host with a "Top" button and one iframe 300 px tall on `src`, below `above` px of space and
// above 1500 more when `above` is not zero, so the iframe is below the host's fold.
const frameHostPage = (src: string, above: number): string =>
  html(
    `<title>frame-host</title><script>${LOG_EVENTS}
    const inner = () => document.getElementById('inner')
    window.loadInner = (path) => { inner().src = path }
    window.innerCall = (name) => { inner().contentWindow[name]() }
    window.innerEvents = () => [...inner().contentWindow.__events]
    window.offsets = () => {
      const frame = inner().contentWindow
      return { host: [scrollX, scrollY], frame: [frame.scrollX, frame.scrollY] }
    }
    ${COVER_THE_FRAME}
    ${COVER_WITH_TAG}
    window.coverTheFrameWithTag = coverWithTag
  </script>`,
    `<button id="top" type="button">Top</button>${above ? `<div style="height:${String(above)}px"></div>` : ''}
  <iframe id="inner" title="Inner" src="${src}" style="width:400px;height:300px"></iframe>${above ? '<div style="height:1500px"></div>' : ''}`,
  )

export interface FrameNestPage {
  __events: string[]
  innerEvents: () => string[]
  coverTheFrame: () => void
}

// The top of an iframe inside an iframe: `/frame-middle` holds the short Pay document.
const FRAME_NEST_PAGE = html(
  `<title>frame-nest</title><script>${LOG_EVENTS}
    window.innerEvents = () => {
      const middle = document.getElementById('outer').contentDocument
      return [...middle.getElementById('inner').contentWindow.__events]
    }
    ${COVER_THE_FRAME}
  </script>`,
  `<iframe id="outer" title="Outer" src="/frame-middle" style="width:500px;height:400px"></iframe>`,
)

const FRAME_MIDDLE_PAGE = html(
  `<title>frame-middle</title><script>${LOG_EVENTS}</script>`,
  `<p>Middle</p><iframe id="inner" title="Inner" src="/frame-inner-short" style="width:400px;height:300px"></iframe>`,
)

export interface FramePaneHostPage {
  innerHits: () => string[]
}

// The tall pane page's header, pane and footer around an iframe 700 by 1 000 px with no border,
// whose document holds a 600 by 900 px "Go" button at its top that logs its double clicks and
// context menus with their offsets. The pane shows the iframe from y 0 to 500 as it stands.
const FRAME_PANE_HOST_PAGE = html(
  `<title>frame-pane-host</title><style>${PANE_BARS_STYLE}`
    + `#inner{display:block;width:700px;height:1000px;border:0}</style><script>
    window.innerHits = () => [...document.getElementById('inner').contentWindow.__hits]
  </script>`,
  `${PANE_HEADER}<div id="scroller"><iframe id="inner" title="Inner" src="/frame-pane-inner">`
    + `</iframe></div>${PANE_FOOTER}`,
)

const FRAME_PANE_INNER_PAGE = html(
  '<title>frame-pane-inner</title>'
    + '<style>body{margin:0}#go{display:block;width:600px;height:900px;border:0;padding:0}</style>',
  `<button id="go" type="button">Go</button><script>${LOG_BUTTON_HITS}</script>`,
)

// A fixed dialog "Settings" over the whole view of the document that runs it, which takes pointer
// input whatever its ancestors take.
const PUT_THE_SETTINGS_DIALOG_OVER = `window.putTheSettingsDialogOver = () => {
      const dialog = document.createElement('div')
      dialog.setAttribute('role', 'dialog')
      dialog.setAttribute('aria-modal', 'true')
      dialog.setAttribute('aria-label', 'Settings')
      dialog.style.cssText =
        'position:fixed;inset:0;pointer-events:auto;background:rgba(0,0,0,.4)'
      document.body.append(dialog)
    }`

export interface FrameModalHostPage {
  __events: string[]
  innerEvents: () => string[]
  openTheNativeDialog: () => void
  makeTheWrapperInert: () => void
  stopPointerInput: () => void
  putTheSettingsDialogOver: () => void
}

// The short Pay document in an iframe 400 by 300 px inside a wrapper, and a native dialog "Confirm
// delete". `openTheNativeDialog` shows it as a modal, `makeTheWrapperInert` sets `inert` on the
// wrapper, `stopPointerInput` gives the body `pointer-events: none`, and `putTheSettingsDialogOver`
// puts the dialog "Settings" over the whole view.
const FRAME_MODAL_HOST_PAGE = html(
  `<title>frame-modal-host</title><script>${LOG_EVENTS}
    window.innerEvents = () => [...document.getElementById('inner').contentWindow.__events]
    window.openTheNativeDialog = () => { document.getElementById('dlg').showModal() }
    window.makeTheWrapperInert = () => { document.getElementById('wrapper').inert = true }
    window.stopPointerInput = () => { document.body.style.pointerEvents = 'none' }
    ${PUT_THE_SETTINGS_DIALOG_OVER}
  </script>`,
  `<div id="wrapper"><iframe id="inner" title="Inner" src="/frame-inner-short" style="width:400px;height:300px"></iframe></div>
  <dialog id="dlg" aria-label="Confirm delete"><p>Delete the file?</p></dialog>`,
)

export interface ModalOffsetPage {
  __events: string[]
  openTheNativeDialog: () => void
  stopPointerInput: () => void
  putTheSettingsDialogOver: () => void
}

// The offset page's large "Go" button, its document's pointer and mouse events logged, and a
// native dialog "Confirm delete", with the same changes as the host page above.
export const MODAL_OFFSET_PAGE = html(
  `<style>${OFFSET_BUTTON_STYLE}</style><script>{
    window.__events = []
    for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click', 'dblclick']) {
      document.addEventListener(type, (event) => {
        const target = event.composedPath()[0]
        window.__events.push(type + ' ' + (target.id || target.localName))
      }, { capture: true })
    }
    window.openTheNativeDialog = () => { document.getElementById('dlg').showModal() }
    window.stopPointerInput = () => { document.body.style.pointerEvents = 'none' }
    ${PUT_THE_SETTINGS_DIALOG_OVER}
  }</script>`,
  `<button id="go" type="button">Go</button>
  <dialog id="dlg" aria-label="Confirm delete"><p>Delete the file?</p></dialog>`,
)

export interface ShadowFramePage {
  makeTheWrapperInert: () => void
  openTheShadowDialog: () => void
  putTheSettingsDialogOver: () => void
}

// An open shadow root, whose host sits inside a wrapper, holding an iframe 400 by 300 px and a
// native dialog "Confirm delete". `openTheShadowDialog` shows that dialog as a modal.
export const SHADOW_FRAME_PAGE = html(
  `<script>{
    window.makeTheWrapperInert = () => { document.getElementById('wrapper').inert = true }
    window.openTheShadowDialog = () => {
      document.getElementById('host').shadowRoot.getElementById('dlg').showModal()
    }
    ${PUT_THE_SETTINGS_DIALOG_OVER}
  }</script>`,
  `<div id="wrapper"><div id="host"></div></div><script>{
    document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML =
      '<iframe id="inner" title="Inner" style="width:400px;height:300px"></iframe>'
      + '<dialog id="dlg" aria-label="Confirm delete"><p>Delete the file?</p></dialog>'
  }</script>`,
)

// Two native dialogs, "Edit profile" and "Discard changes?", shown as modals in that order. The
// second, 320 px wide with no padding and no border, holds a pane 200 px tall with its own scroll
// around an iframe 300 by 600 px with no border, and a block 100 px tall under the pane: in a view
// 1 280 by 720 it is centred at left 480 and top 210, 300 px tall.
export const TWO_MODALS_FRAME_PAGE = html(
  `<style>#second{width:320px;padding:0;border:0}#pane{height:200px;overflow:auto}`
    + `#inner{display:block;width:300px;height:600px;border:0}#below{height:100px}</style>`,
  `<dialog id="first" aria-label="Edit profile"><p>Profile</p></dialog>
  <dialog id="second" aria-label="Discard changes?"><div id="pane"><iframe id="inner" title="Inner"></iframe></div><div id="below">Below</div></dialog>
  <script>{
    document.getElementById('first').showModal()
    document.getElementById('second').showModal()
  }</script>`,
)

const FRAME_PAGES: Record<string, string> = {
  '/frame-host': frameHostPage('/frame-inner-short', 0),
  '/frame-modal-host': FRAME_MODAL_HOST_PAGE,
  '/frame-pane-host': FRAME_PANE_HOST_PAGE,
  '/frame-pane-inner': FRAME_PANE_INNER_PAGE,
  '/frame-host-low': frameHostPage('/frame-inner-a', 1500),
  '/frame-host-low-short': frameHostPage('/frame-inner-short', 1500),
  '/frame-inner-a': framePayPage('frame-inner-a', true),
  '/frame-inner-b': framePayPage('frame-inner-b', true),
  '/frame-inner-short': framePayPage('frame-inner-short', false),
  '/frame-nest': FRAME_NEST_PAGE,
  '/frame-middle': FRAME_MIDDLE_PAGE,
}

export interface FramePages {
  url(path: string): string
  close(): Promise<void>
}

// The frame pages on a loopback server, one origin for every document.
export async function startFramePages(): Promise<FramePages> {
  const server = createServer((req, res) => {
    const body = FRAME_PAGES[(req.url ?? '/').split('?')[0]]
    res.writeHead(body === undefined ? 404 : 200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    res.end(body ?? 'not found')
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const { port } = server.address() as AddressInfo
  return {
    url: (path: string) => `http://127.0.0.1:${String(port)}${path}`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => { resolve() })
    }),
  }
}
