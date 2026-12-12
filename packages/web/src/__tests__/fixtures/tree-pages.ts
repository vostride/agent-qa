// Pages for the tests on what a web tree prints, each opened with `setContent`, so none needs a
// server.

const html = (body: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body>${body}</body></html>`

// Three hundred characters of a list item's own text.
export const LONG_ROW_TEXT = `${'word '.repeat(59)}final`

// Text folded into elements: a heading and a cell named by `aria-label` over other words, a cell
// named from its content, a dialog that holds only a paragraph, a list item with a long text and a
// button, and a button named from its content.
export const OWN_TEXT_PAGE = html(`
  <h1 aria-label="Account">Your account details</h1>
  <table>
    <tr><td aria-label="Total">$89.00</td><td>Free shipping</td></tr>
  </table>
  <div role="dialog" aria-label="Notice"><p>Your order ships tomorrow.</p></div>
  <ul>
    <li>${LONG_ROW_TEXT} <button type="button">Edit</button></li>
  </ul>
  <button type="button">Continue</button>`)

// Each of the four flags set, unset and not stated: checkboxes, tabs, an open and a closed select,
// disclosure buttons, an open and a closed details, and toggle buttons, with mixed where it exists.
export const STATE_MARKS_PAGE = html(`
  <label><input type="checkbox" checked> Ticked</label>
  <label><input type="checkbox"> Unticked</label>
  <label><input type="checkbox" id="partly"> Partly</label>
  <div role="checkbox" tabindex="0">Unstated box</div>
  <div role="tablist" aria-label="Product">
    <button role="tab" aria-selected="true">Overview</button>
    <button role="tab" aria-selected="false">Specs</button>
    <button role="tab">Reviews</button>
  </div>
  <label>Sizes <select multiple size="3">
    <option selected>Small</option><option>Medium</option><option selected>Large</option>
  </select></label>
  <label>Colour <select>
    <option>Red</option><option selected>Green</option><option>Blue</option>
  </select></label>
  <button aria-expanded="true">Menu</button>
  <button aria-expanded="false">Filters</button>
  <button>Save</button>
  <details open><summary role="button">Shipping</summary><p>Ships in two days.</p></details>
  <details><summary role="button">Returns</summary><p>Free within a month.</p></details>
  <button aria-pressed="true">Bold</button>
  <button aria-pressed="false">Italic</button>
  <button aria-pressed="mixed">Underline</button>
  <button>Clear</button>
  <script>document.getElementById('partly').indeterminate = true</script>`)

// A level-two heading, a field the page marks invalid and a field that holds focus.
export const FOCUS_AND_VALIDITY_PAGE = html(`
  <h2>Delivery</h2>
  <label>Email <input id="email" type="email" aria-invalid="true"></label>
  <label>Name <input id="name"></label>
  <script>document.getElementById('name').focus()</script>`)

// A field of each kind a value is read from: text fields to fill and an empty one, a textarea of
// two lines, a contenteditable with a line break and a quote, a field the page's own script gives
// 5 000 characters, three selects, a link and a field with a placeholder.
export const VALUES_PAGE = html(`
  <label>Email <input id="email" type="email"></label>
  <label>Nickname <input id="nickname"></label>
  <label>Notes <textarea id="notes">first line
second line</textarea></label>
  <div contenteditable="true" role="textbox" aria-label="Bio">Line one<br>He said "hi"</div>
  <label>Essay <input id="essay"></label>
  <label>Country <select><option>Chile</option><option selected>Peru</option></select></label>
  <label>Colour <select>
    <option value="r">Red</option><option value="g" selected>Green</option>
  </select></label>
  <label>Toppings <select multiple>
    <option selected>Cheese</option><option>Ham</option><option selected>Olives</option>
  </select></label>
  <a href="https://example.test/help">Help</a>
  <label>Phone <input id="phone" placeholder="+1 555 0100"></label>
  <script>document.getElementById('essay').value = 'x'.repeat(5000)</script>`)

// A control of each kind with limits: an ARIA slider with a value text, one whose minimum is
// written to read as a ref, a range input, a number input, and a determinate and an indeterminate
// native progress bar.
export const RANGES_PAGE = html(`
  <div role="slider" aria-label="Volume" aria-valuenow="40" aria-valuetext="40 percent"
    aria-valuemin="0" aria-valuemax="100" tabindex="0" style="width: 200px; height: 20px"></div>
  <div role="slider" aria-label="Pan" aria-valuenow="5" aria-valuemin="0 [ref=e1]"
    aria-valuemax="10" tabindex="0" style="width: 200px; height: 20px"></div>
  <label>Level <input type="range" min="0" max="10" value="10"></label>
  <label>Guests <input type="number" min="1" max="5" value="2"></label>
  <progress aria-label="Upload" value="30" max="100"></progress>
  <progress aria-label="Sync"></progress>`)

// A native dialog the page's own script opens with `showModal()`, holding a paragraph and a field.
export const NATIVE_MODAL_PAGE = html(`
  <button type="button">Behind the dialog</button>
  <dialog id="sign-in" aria-label="Sign in">
    <p>Use your work email.</p>
    <label>Email <input id="email" type="email"></label>
  </dialog>
  <script>document.getElementById('sign-in').showModal()</script>`)

// Open dialogs of each shape: two `aria-modal` dialogs and an `aria-modal` alert dialog, a native
// dialog opened without `showModal()`, and a region that carries `aria-modal`.
export const ARIA_MODAL_PAGE = html(`
  <div role="dialog" aria-modal="true" aria-label="Shipping address">
    <label>Street <input id="street"></label>
  </div>
  <div role="dialog" aria-modal="true" aria-label="Gift note">
    <label>Note <input id="note"></label>
  </div>
  <div role="alertdialog" aria-modal="true" aria-label="Remove the item?">
    <button type="button">Remove</button>
  </div>
  <dialog open aria-label="Cookie notice"><button type="button">Accept</button></dialog>
  <section role="region" aria-modal="true" aria-label="Promotions">
    <button type="button">See offers</button>
  </section>`)

// Text inside containers: a sign-in dialog whose paragraphs, labels, fields, button and an error
// under its email field sit in that order, one paragraph holding a `strong`; beside it, under
// `main`, a paragraph holding an `em` and an article of a sentence, a link and another sentence.
export const SIGN_IN_DIALOG_PAGE = html(`
  <div role="dialog" aria-label="Sign in">
    <p>Use your work email.</p>
    <p>New here? <strong>Create</strong> an account below.</p>
    <label for="email">Email</label>
    <input id="email" type="email">
    <p>Enter a valid email address.</p>
    <label for="password">Password</label>
    <input id="password" type="password">
    <button type="button">Continue</button>
    <p>We never share your email.</p>
  </div>
  <main>
    <p>Read the <em>full</em> terms first.</p>
    <article>
      <p>Orders ship in two days.</p>
      <a href="/returns">Returns</a>
      <p>Returns are free within a month.</p>
    </article>
  </main>`)

// A button named from its word that holds an empty text field, and a heading that holds a link.
export const BUTTON_HOLDING_A_FIELD_PAGE = html(`
  <button type="button">Unlock <input type="text" aria-label="Pin"></button>
  <h2>Plan details <a href="#compare">compare</a></h2>`)

// A checkbox and a radio, each owning the span after it, its label, through `aria-owns`.
export const OWNED_LABELS_PAGE = html(`
  <input type="checkbox" aria-owns="terms"><span id="terms">Accept the terms</span>
  <input type="radio" aria-owns="billing"><span id="billing">Monthly billing</span>`)

// Inputs whose value is their label: a submit, a reset, a button, an image and a submit given the
// heading role, beside a text field holding a value.
export const BUTTON_INPUTS_PAGE = html(`
  <input type="submit" value="Go">
  <input type="reset" value="Clear">
  <input type="button" value="Press">
  <input type="image" alt="Pic" src="data:," style="width: 40px; height: 20px">
  <input type="submit" value="Send" role="heading">
  <label>City <input id="city" value="Pune"></label>`)
