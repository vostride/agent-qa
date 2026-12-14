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

// A visible iframe with an empty document.
export const EMPTY_IFRAME_PAGE = html('<iframe title="Empty" srcdoc=""></iframe>')

// This iframe has a child button but no area in which to show it.
export const ZERO_SIZE_IFRAME_PAGE = html(`
  <iframe style="width:0;height:0;border:0" srcdoc="<button>Hidden</button>"></iframe>`)

// The preview is visible but the host iframe takes no pointer input.
export const NO_POINTER_IFRAME_PAGE = html(`
  <iframe title="Preview" style="pointer-events:none"
    srcdoc="<button>Open preview</button>"></iframe>`)

// The button sits inside a frame with a five-pixel border and seven pixels of padding.
export const PADDED_IFRAME_PAGE = html(`
  <iframe style="border:5px solid;padding:7px" srcdoc="<button>Save</button>"></iframe>`)

// The button's frame has neither a border nor padding.
export const BORDERLESS_IFRAME_PAGE = html(`
  <iframe style="border:0;padding:0" srcdoc="<button>Send</button>"></iframe>`)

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
