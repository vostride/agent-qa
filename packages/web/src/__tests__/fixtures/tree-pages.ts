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
