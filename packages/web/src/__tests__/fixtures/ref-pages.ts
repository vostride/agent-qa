// Pages for the tests on the refs a caller holds: which elements get one, and what a held ref
// reaches.

const html = (head: string, body: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>body{margin:8px}</style>${head}</head><body>${body}</body></html>`

export interface ClicksPage {
  __clicks: string[]
}

// Controls Playwright gives no native ref, beside ones it does: a control that takes no pointer
// input, one disabled the way component libraries do it, one of zero size, and a container that
// takes no pointer input with one child that takes it back.
export const NODES_WITHOUT_A_NATIVE_REF_PAGE = html(
  `<script>window.__clicks = []</script>`,
  `<button type="button" onclick="window.__clicks.push('Plain')">Plain</button>
  <button type="button" style="pointer-events:none">No pointer events</button>
  <button type="button" disabled style="pointer-events:none">Disabled the library way</button>
  <button type="button" disabled>Disabled natively</button>
  <button type="button" style="width:0;height:0;padding:0;border:0;overflow:hidden">Zero size</button>
  <div role="region" aria-label="Toasts" style="pointer-events:none">
    <ul>
      <li style="pointer-events:auto">Saved <button type="button">Undo</button></li>
      <li>Quiet <button type="button">Dismiss</button></li>
    </ul>
  </div>`,
)

export interface FileInputsPage {
  filesOf: (id: string) => string[]
}

// Three hidden file inputs: one shown as one transparent pixel, one of zero size inside the label
// that wraps it, and one with `display: none` behind a button that opens its picker.
export const HIDDEN_FILE_INPUTS_PAGE = html(
  `<script>
    window.filesOf = (id) => Array.from(document.getElementById(id).files).map((file) => file.name)
  </script>`,
  `<input id="one-pixel" type="file" aria-label="Attachment" style="opacity:0;position:absolute;width:1px;height:1px">
  <label>Wrapped <input id="zero-size" type="file" style="width:0;height:0;opacity:0"></label>
  <input id="hidden" type="file" aria-label="Hidden file" style="display:none">
  <button type="button" onclick="document.getElementById('hidden').click()">Upload</button>`,
)
