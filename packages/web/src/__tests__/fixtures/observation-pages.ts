const html = (body: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body>${body}</body></html>`

// Orders declares five hundred rows and twelve columns. Three rows of four cells are present.
export const ORDERS_GRID_PAGE = html(`
  <div role="grid" aria-label="Orders" aria-rowcount="500" aria-colcount="12">
    <div role="row">
      <span role="gridcell">Order 101</span> <span role="gridcell">Tea</span>
      <span role="gridcell">Paid</span> <span role="gridcell">Today</span>
    </div>
    <div role="row">
      <span role="gridcell">Order 102</span> <span role="gridcell">Coffee</span>
      <span role="gridcell">Shipped</span> <span role="gridcell">Yesterday</span>
    </div>
    <div role="row">
      <span role="gridcell">Order 103</span> <span role="gridcell">Milk</span>
      <span role="gridcell">Packed</span> <span role="gridcell">Monday</span>
    </div>
  </div>`)

// Each of the four options belongs to a set of sixteen.
export const COLOURS_LISTBOX_PAGE = html(`
  <div role="listbox" aria-label="Colours">
    <div role="option" aria-setsize="16">Red</div>
    <div role="option" aria-setsize="16">Blue</div>
    <div role="option" aria-setsize="16">Green</div>
    <div role="option" aria-setsize="16">Yellow</div>
  </div>`)

// The button is inside a named busy region.
export const BUSY_REGION_PAGE = html(`
  <section aria-label="Results" aria-busy="true"><button>Refresh</button></section>`)

// The busy wrapper holds no content for the tree.
export const EMPTY_BUSY_PAGE = html('<div aria-busy="true"></div>')

// An ordinary list with no declared size or busy state.
export const PLAIN_LIST_PAGE = html('<ul><li>Tea</li><li>Coffee</li></ul>')

const boxlessButton = '<button style="display: contents"><span>Pay</span></button>'

// The span is visible, but the button has no layout box of its own.
export const BOXLESS_BUTTON_PAGE = html(boxlessButton)

function toolsRegion(top: number) {
  return html(`
    <section aria-label="Tools"
      style="position:absolute;left:40px;top:${top}px;width:200px;height:60px">
      ${boxlessButton}
    </section>`)
}

// The Tools region places the button inside the viewport.
export const BOXLESS_BUTTON_IN_REGION_PAGE = toolsRegion(40)

// The same region sits below the fold.
export const BOXLESS_BUTTON_FAR_PAGE = toolsRegion(3_000)

// A visible iframe with an empty document.
export const EMPTY_IFRAME_PAGE = html('<iframe title="Empty" srcdoc=""></iframe>')

// The main document and Billing each have a textbox. Shipping has only a button.
export const TWO_FRAMES_PAGE = html(`
  <input aria-label="Email">
  <iframe title="Billing" srcdoc="<input aria-label='Card number'>"></iframe>
  <iframe title="Shipping" srcdoc="<button>Ship</button>"></iframe>`)

// This iframe has a child button but no area in which to show it.
export const ZERO_SIZE_IFRAME_PAGE = html(`
  <iframe style="width:0;height:0;border:0" srcdoc="<button>Hidden</button>"></iframe>`)

// The preview is visible but the host iframe takes no pointer input.
export const NO_POINTER_IFRAME_PAGE = html(`
  <iframe title="Preview" style="pointer-events:none"
    srcdoc="<button>Open preview</button>"></iframe>`)

const countEvents = `<script>
  window.resizeEvents = 0
  window.scrollEvents = 0
  window.addEventListener('resize', () => window.resizeEvents++)
  window.addEventListener('scroll', () => window.scrollEvents++)
</script>`

// The button sits inside a frame with a five-pixel border and seven pixels of padding.
export const PADDED_IFRAME_PAGE = html(`
  ${countEvents}
  <iframe style="border:5px solid;padding:7px" srcdoc="
    <button aria-label='Save' style='width:20px;height:20px;background:green'></button>
  "></iframe>`)

// The border and padding place the button half a pixel past a whole-pixel edge on both axes.
export const HALF_PIXEL_IFRAME_PAGE = html(`
  ${countEvents}
  <style>body { margin: 0 }</style>
  <iframe style="display:block;border:2px solid;padding:6.5px" srcdoc="
    <body style='margin:0'>
    <button aria-label='Save' style='display:block;width:20px;height:20px;
      border:0;padding:0;background:green'></button>
  "></iframe>`)

// The button's frame has neither a border nor padding.
export const BORDERLESS_IFRAME_PAGE = html(`
  ${countEvents}
  <iframe style="border:0;padding:0" srcdoc="
    <button aria-label='Send' style='width:20px;height:20px;background:blue'></button>
  "></iframe>`)

// A red block marks the centre of the first thousand pixels. The tall block starts green
// and ends blue. The page counts every scroll and resize, even for a shot of the far button.
export const SHOT_PAGE = html(`
  ${countEvents}
  <style>
    body { margin: 0; height: 5600px }
    section, button { position: absolute }
    #near { left: 310px; top: 470px; width: 180px; height: 60px; background: red }
    #tall {
      left: 30px; top: 1500px; width: 100px; height: 1600px;
      background: linear-gradient(green 400px, blue 400px)
    }
    button { left: 70px; top: 5000px; width: 120px; height: 40px; background: blue }
  </style>
  <section id="near" aria-label="Near"></section>
  <section id="tall" aria-label="Tall"></section>
  <button aria-label="Far"></button>`)

// One block sets the page height and can grow or shrink between observation and capture.
export const GROWING_PAGE = html(`
  ${countEvents}
  <style>body { margin: 0 }</style>
  <div id="fill" style="height:500px"></div>`)

// The fixed button crosses the viewport's bottom edge without making the page taller.
export const FITTING_PAGE = html(`
  ${countEvents}
  <style>
    body { margin: 0 }
    #fill { position: relative; height: 500px }
    button { position: absolute; left: 20px; width: 100px; height: 40px }
  </style>
  <div id="fill">
    <button style="top:20px">Inside</button>
    <button style="bottom:0">Edge</button>
    <button style="position:fixed;left:200px;bottom:-20px">Overhang</button>
  </div>`)

// Only the width exceeds the viewport, with one button beyond its right edge.
export const WIDE_PAGE = html(`
  ${countEvents}
  <style>
    body { margin: 0 }
    #fill { width: 1400px; height: 500px }
    button { position: absolute; top: 20px; width: 100px; height: 40px }
  </style>
  <div id="fill">
    <button style="left:20px">Near</button>
    <button style="left:1200px">Right</button>
  </div>`)

// A scroll swaps the red button for a blue block or brings the green button into view.
export const MOVED_PAGE = html(`
  ${countEvents}
  <style>
    body { margin: 0; height: 3000px }
    div, button { position: absolute; left: 20px; width: 100px; height: 40px }
    div { top: 60px; background: blue }
    [aria-label="Near"] { top: 360px; background: red }
    [aria-label="Far"] { top: 900px; background: green }
  </style>
  <div aria-hidden="true"></div>
  <button aria-label="Near"></button>
  <button aria-label="Far"></button>`)

// Each order takes two hundred pixels. The last button sits just beyond the Orders region.
export const LONG_PAGE = html(`
  <h1>Order history</h1>
  <section aria-label="Orders">
    <ul>
      ${Array.from(
        { length: 25 },
        (_, i) => `<li style="height:200px"><button>Open order ${i + 1}</button></li>`,
      ).join('')}
    </ul>
  </section>
  <button>Far action</button>`)

// The button is at the top of its document, but the iframe is well below the fold.
export const IFRAME_BELOW_FOLD_PAGE = html(`
  <div style="height:2000px"></div>
  <iframe srcdoc="<button>Preview</button>"></iframe>`)

// The iframe is in view. Only the first button fits in its three hundred pixels.
export const TALL_IFRAME_PAGE = html(`
  <iframe height="300" srcdoc="
    <button>Near</button>
    <div style='height:1000px'></div>
    <button>Clipped</button>"></iframe>`)

// A single fixed button stays in place while the 1,400 px page scrolls.
export const FIXED_BUTTON_PAGE = html(`
  <style>body { margin: 0; height: 1400px }</style>
  <button style="position: fixed; top: 40px; left: 40px">Save</button>`)

// A field, a checkbox, a paragraph the page replaces, a second tab and room to scroll.
export const CHANGING_PAGE = html(`
  <input aria-label="City">
  <input type="checkbox" aria-label="Gift wrap">
  <p id="status">Awaiting review</p>
  <button onclick="document.getElementById('status').textContent = 'Ready to ship'">
    Update status
  </button>
  <a target="_blank" href="about:blank">Open receipt</a>
  <div style="height:2000px"></div>`)
