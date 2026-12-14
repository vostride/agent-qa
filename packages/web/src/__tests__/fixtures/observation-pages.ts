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
