# agent-qa package instructions: @vostride/agent-qa-web

## Scope

This package owns browser automation through Playwright, page observation
(Playwright's JSON aria snapshot, the page read and scroll capture), action
validation, smart waits, scrolling helpers, screenshots, and accessibility
checks. It launches a browser here or connects to a remote one (a Playwright
server or a CDP endpoint).

`src/observation.ts` is the only module that names Playwright's aria snapshot
API. It takes the observation and the re-capture before dispatch, with
agent-qa's overlays hidden and the two bounds (5 s, then one retry at 30 s).
Nothing else in the package takes a snapshot, the scroll compound included. The
arch aria-snapshot-owner lint (`packages/arch/src/lint/aria-snapshot-owner.ts`)
enforces it across every workspace member's non-test sources.

The tree is read from `ariaSnapshotJSON()` by `src/tree-reader.ts`, which is
pure. Values and the flags the snapshot leaves out are read in the page by
`src/enrichment.ts`: one page read per frame, and one more call, a lookup by the
node's own ref, for each kept node with a native ref and no box that the frame's
read left without an element. A lookup has a short bound of its own, 2 s or the
caller's bound where that is shorter, so an element that left the page after the
snapshot costs an observe that bound and leaves its node unread. A child frame
is read through one of its own native refs or, where none of its nodes has one,
through its iframe's ref (`childFrameTarget` in `src/enrichment.ts`), in that
frame's one read. A frame whose key names a place, behind an iframe node with no
native ref, stays unread: Playwright fills an iframe's children only through its
ref, so such a frame has no node and nothing in it prints. A field's own text
child, which is its value as Playwright prints it, names nothing and folds
nowhere. The same holds for a node the page read says is a native text-entry
control, whatever role the page gave it: a `textarea`, or an `input` that is no
submit, button, reset, image, checkbox, radio or file input, such as a password
input (`isNativeTextEntry` in `src/tree-reader.ts`). The rule reads the tag and
the input type the page read gives for the node, never whether a value was read.
Where the page read gave the node no record, or one that contradicts the node
and is set aside, the rule cannot fire and the node's text is read by its role
alone. A control named from content that Playwright leaves unnamed is named by
its own text, unless it is a native text-entry control. A password input's value
is read and printed like any input's, and nothing looks for a value in the
page's names and text. The web adapter sets neither the value status `withheld`
nor `holdsValue`, which ctrl's grammar still prints for a state that carries
them. A node of a value role whose record is missing, set aside, empty or
malformed reads `value: not read`: every record the page read builds names its
element's tag, and one that names none gives no value (`valueOf` in
`src/tree-reader.ts`). An input of type submit, button, reset or image carries
no value (`valueOf`): it holds nothing typed, and the label it shows is its name
unless the page names it otherwise. The page read gives a checkbox, a radio and
a file input no value (`read` in `src/page/read-frame.ts`). The core masks a
declared secret where it prints as a value; a name Playwright computes through a
field is page text, which the core does not mask. The read tells an `input` by
its tag, its namespace and local name, never by the frame's own class, so one
made in another document and moved into the frame is read as an input; the walk
tells a slot the same way and takes its assigned nodes by their node type. A
`textarea`, a `select`, an editable element, a progress bar, an option and a
`details` are told by the frame's own classes, so one moved in from another
document is not read as what it is. A lookup by an element's own ref still tests
the frame's `Element` class, so an element moved in from another document may
get no record there.

`readSnapshotTree` returns a text run for every piece of text it folds, with
the element it folds into and the element it comes before, and a run with no
owner for text under no kept element. Runs are grouped so a dropped subtree with
no kept element is one run and strings that follow one another are one run; the
runs an element owns, joined by one space, are its text. It emits none under a
field.

In its one read per frame, `readFrame` (`src/page/read-frame.ts`) also reads
a native progress bar's value and maximum. Like the check before each action,
it recognizes a native modal dialog or a shown `dialog` or `alertdialog` with
`aria-modal="true"`.
The same walk counts elements and busy regions. It reads `aria-setsize`,
`aria-rowcount`, `aria-colcount`, whether an element is in or contains an
`aria-busy="true"` region, and the content inset of every iframe it reads.
The inset adds the left and top border and padding. The read records it even
when both offsets are zero. The whole tree's nodes carry the declarations
in `read.declared` and the inset in `read.inset`. Keep both out of the
element attribute bag.
`progressbar` is a value role, so one the read did not reach says
`value: not read`. The read matches each node to its element by order, box and
role: the next element after the last match with the node's box that
Playwright's tree keeps and that fits the role, by its tag or its role
attribute, as editable content for a `textbox`, or as any element where no tag
gives the role. Where a tag gives the role, or the element carries the role in
its own attribute, it is the node (`settle` in `src/page/read-frame.ts`). Where
it fits only because no tag gives the role, an element inside it with its box
that carries the role in its attribute gets the record; where none does and the
kept elements inside it with its box outnumber the unbroken run of nodes with
the same box that follows the node in the snapshot, which one is the node cannot
be told, and the node is left unread. So where a wrapper whose tag gives the
role has no node of its own, the node of an element inside it with its box takes
the wrapper's record: the native-field rule cannot fire for a field drawn
exactly inside such a wrapper, and what is typed into the field is read as page
text, which can name the node and its row, not as a value.

`observeDocument` (`src/adapter.ts`) lists the context's pages through
`readTabs`, started beside the scroll capture: the index is the page's place
from 0, each title read is caught and bounded by `TAB_TITLE_READ_TIMEOUT_MS`
(1 s), a reused remote default context's earlier tabs are listed, and no title
or address is logged. What the tree prints of the runs, the facts and the tabs
is decided by ctrl's renderer, not here.

One ref table serves a browser session, from `setup` to `cleanup`.
`src/session-refs.ts` owns its instance and composes its key from the
adapter's number for the page, the attempt, the frame's key, the frame's
document generation and Playwright's native ref. A fresh attempt keeps the
counter and retires every earlier ref. A node without a Playwright native ref
(zero size, or no pointer input) gets no ref.

A frame's key is its place in the snapshot's iframe nesting, never a ref's
prefix. The generation is `performance.timeOrigin`, read through
`Performance.prototype`'s getter inside reads an observe already makes: the
overlay pair for the main frame, the page read for a child frame. Where that
read throws or gives no finite number, as on a page that replaces `performance`
or declares its own `Performance`, the generation is a token agent-qa keeps on
the document object under `Symbol.for('agent-qa.document-generation')`: a
random negative integer minted in Node (`src/generation-candidate.ts`), handed
to the page function as an argument and stored once, as a property that is not
enumerable, and only on such a document. Six page functions each hold the
whole generation read in their own body and never throw for it. They are
the overlay pair, `readGeneration`, `readFrame`, `readTargetState` and
`readCaptureFacts` in `src/page/capture-facts.ts` around an image.

Before any input `src/binding.ts` checks every ref an action names: the
session's entry, its page and attempt, one re-capture, the frame's generation
read after it, then role, tidied name and row; a scroll's container gets all
but the last. The row is compared by the stated row words the core hands in for
that lane (`ExecuteOptions.statedRowWords`), which the current row must hold,
an unknown row being a change, and whole otherwise; words with no word in them
are no words, and the whole row is compared. A changed row's block carries the
row text as the observation showed it (the entry's `shownRowText`) and
no current row, since the row as it is now is read without the page's
facts. For a verb the check reads,
the target's live state is then read once through the ref by
`src/page/target-state.ts`, in the target's own frame. For a target inside an
iframe that is the same read that gives the frame's generation, and it returns
before it reads or scrolls anything when the generation differs or the
comparison already failed. What it cannot confirm is refused with a typed block
and nothing sent. A re-capture that rejects on an open page is refused as a new
document; on a closed page the check fails as any call on that page does.
Refs resolve through `page.getByRef()` on a native ref the session stored, and
through nothing else. Aria tracing is never turned on. Both sides of the
comparison read a snapshot without the page's facts, and `comparedElementsOf`
(`src/binding.ts`) builds the elements of each. An observe reads its snapshot a
second time that way, with no page call (`comparedNodes` from `observeTree` in
`src/observation.ts`), and the session's entry (`src/session-refs.ts`) keeps
that reading's name and row, and the row as the observation showed it. The
state, the tree, the hashes and the prompts take the reading made with the
page's facts, and the compared reading is made without them. The facts never
decide a node's place, so the two readings are index-aligned.

`src/target-check.ts` decides the live read's answer for the verb's kind. A
click, a double click and a right click are refused when the target is hidden,
inert, disabled or covered; a hover when it is hidden, inert or covered, since a
disabled control still takes a hover; a fill and a clear when it is hidden,
inert, disabled, read-only or outside an open modal dialog; a select, a focus
and a paste when it is hidden, inert, disabled or outside an open modal dialog.
The reason is the first that holds of hidden, inert, disabled, read-only,
outside-modal and covered. A file upload, a copy and a scroll's container get
the binding check only.

The role check is made before the binding check and the live read, on the role
of the session's entry: an action its target's role refuses, such as a fill on
a button, gets the binding check only, so nothing is read live, scrolled or
armed for it. A ref that is not confirmed still comes back as its binding
refusal, and the role's sentence is returned after every lane's binding check.

Hidden is Playwright's meaning: `checkVisibility()`, a computed `visibility` of
`visible` and a box with width and height. Opacity is never read. A target
hidden after the observation never reaches the live read: the re-capture issues
no native ref for it, so the binding steps refuse it as `binding-lost`, a ref
whose element is gone, with the fresh observation and proposal a stale ref
carries. The read's own hidden answer is for an element hidden between the
re-capture and the read.

A pointer or hover target is tested at the point the action would press,
rounded to whole pixels, after it is brought into view and in each of the
alignments Playwright's own click tries (as it stands, then `end`, `center` and
`start`); the first where nothing covers it is kept. A point given by the
action's offset is judged in no alignment that leaves it outside the window.
Inside the window it is judged where the target is in the page's stack at it:
the list `elementsFromPoint` gives there, asked of the target's own root, holds
the target or something inside it. An alignment skips it only where the target
could take pointer input and is not in the stack there, as where a scrolling
ancestor clips it. A target takes no pointer input when its computed
`pointer-events` is `none` or a native modal dialog is open and the top one
does not hold it; its point is then judged as any other, and what the page
answers with there is named. When no alignment judges the point it is left
unjudged: nothing is refused, no parent frame is asked, and Playwright scrolls
to the point and runs its own hit test. The target or anything inside it
passes; anything else covers it, the target's own label included, and
agent-qa's `[data-agent-qa-internal]` elements are left out. A pointer target
inside an iframe is then tested in each parent frame, on its iframe element
(`readFrameHit`). A parent frame's point is left unjudged, and the walk ends
with nothing refused, where it is outside that frame's view, or where the
iframe could take pointer input and is not in that frame's stack there. An
iframe that takes none, by either of the two above or by the `inert` attribute
on it or above it in the flat tree, is judged, and a dialog over it is named.
Text entry, select and focus are refused under `inert` and outside an open
modal dialog, native or `aria-modal`, and have no other cover test: a toast, a
sticky header or a floating label never refuses a fill.

What covers a target is named by the dialog the hit is in, else a dialog the
hit holds, else the nearest name the page states (`aria-label` or
`aria-labelledby`), else the text the page shows (`innerText`). That text
leaves out text under `display: none` or `visibility: hidden` and in a closed
`details`, script and style text, and the values of inputs and textareas; it
keeps a `select`'s option labels, chosen or not, the text of a `contenteditable`
editor, and text hidden only by a clip or by `opacity: 0`. The target's own
label is named as itself, and a cover that is no HTML element has a role and no
name. The page returns no more than 2 000 characters of a cover's name or role
(`PAGE_TEXT_BOUND` in `src/target-check.ts`, handed to the page as an argument
and applied again in Node), and nothing cuts either to what is stored before
the core has masked it.

The check waits for nothing and retries nothing; Playwright's own wait inside
the action, within its bound, is the backstop. A blocked target is a typed block
(`blockedTarget`: the reason, the ref, `inputSent: false`, and what covers it or
the dialog it is outside), never a binding outcome, and its sentence holds no
app text. The check brings the target of every verb it checks into view, a
fill, a clear, a select, a focus and a paste as a pointer verb, and reports the
scroll under `targetScrolled` on a success, a refusal, a failed action and a
cut-short action alike; a file upload and a copy are not scrolled by it. A
result's box is where the element was when the input was sent.

Every Playwright call an action makes takes its options from
`src/action-budget.ts`: the smaller of `ACTION_TIMEOUT_MS` (30 s) and what is
left of the step, never zero, with the step's abort signal. A spent budget makes
no call. The navigations, `waitForUrl`, `waitFor` and the scroll helper's read
keep their own timeouts. An explicit wait whose `timeoutMs` is not a finite
number above zero is refused before any page call, and a selector wait takes
the step's signal as the text waits do. A cut-short call is told by its type
and the signal, never by its text, and comes back with the block `cutShort`. A
timeout is a cut-short call only for a verb the check arms the witness for: a
navigation, an explicit wait, a tab action, a copy or a file upload that runs
out fails as it did, with its own message, and one aborted in flight reads
unknown. A budget spent before an action's first call that can send input is
cut short before input, and unknown is kept for a compound cut between two of
its calls. After an aborted call the failure path takes no screenshot and reads
no box. After any other failure the screenshot and the box read take the
budget's options, the signal included, and are not made when nothing is left.
The budget is read again before the box read, so a screenshot that used what
was left leaves none.

The live read arms the input witness on the target's frame's window:
capture-phase passive listeners for pointer, mouse, key, `beforeinput`, `input`,
`change` and `focusin` events that only count, and never prevent, stop or change
an event. The count is kept in a small object under
`Symbol.for('agent-qa.input-witness')`, as a property that is not enumerable,
with its one counting function. Each arm sets the count to zero and registers
that same function again, so the listeners are there after a `document.open()`
removed them; the browser keeps one set, and agent-qa removes none. It is read
only after an abort or a timeout, by `src/page/input-witness.ts` through
the ref within `WITNESS_READ_TIMEOUT_MS` (1 s). An abort with nothing counted is
cancelled before input, and a timeout with nothing counted fails with
Playwright's message; anything counted, or a witness that cannot be read, is an
unknown outcome. It and the document's generation token are the two values
agent-qa keeps on a page under a symbol.

A fill in append mode focuses its field and does not click it.

Code that runs in the page lives in `src/page`, a TypeScript project of its own
checked against the DOM lib; the rest of the package has no DOM lib. A page call
(`evaluate`, `evaluateHandle`, `evaluateAll`, `waitForFunction`,
`addInitScript`, `$eval`, `$$eval`) is handed a function imported from there:
none is written inline or as a string, and what varies is passed as an argument,
never built into code as text. Each page function holds everything it uses in
its own body, since Playwright sends it to the page as source, and the Node side
narrows what it reads from a result. A page function's exported signature names
no DOM type: the package's `typecheck` checks the declarations the page project
emits without the DOM lib (`tsconfig.page-types.json`) and fails on one, since
the Node side would otherwise read it as `any`. Two strings are not page
functions: a run's own JavaScript (`action.expr`), which is the test author's,
and the constant the live stream's keepalive sends through the CDP command
`Runtime.evaluate`, which takes text only. The arch web-page-code-owner lint
(`packages/arch/src/lint/web-page-code-owner.ts`) enforces it for Playwright's
page calls.

The package's sources hold no explicit `any` outside tests, neither a cast nor
an annotation. The arch web-no-explicit-any lint
(`packages/arch/src/lint/web-no-explicit-any.ts`) enforces it.

`undoMemberLeaks` undoes routes, offline mode, the throttle and the dialog arm
and nothing else. Web is the only adapter that implements it.

`startFreshAttempt` keeps a live browser launched here and replaces its
context, and launches again once only for a dead browser or one whose context
will not open. It never closes a live remote session or a reused default
context, which it resets in place, and never acquires a remote session before
it has released the old one: it opens one new session at most. A failure it
reports names a remote by name, protocol and origin only.

Even a child frame with no snapshot nodes gets one read through its iframe's
native ref. Chromium can supply that ref with `pointer-events: none`. A child
with no ref to reach it stays unread. Its status is `not-shown` if the iframe
has zero width or height and `unreachable` otherwise. A rejected read is
`failed`.
`observationFactsOf` on the adapter returns the `aria-snapshot` reader,
frame facts and `measured`. Each frame has a key and read status, with its
generation, element count and busy region count when available. In
`src/observation.ts`, `captureWebScroll` keeps each finite scroll offset and
viewport dimension read alongside the tree in `measured`. A failed read
leaves that block empty. On web, `state.visible` means the element has a
box and is not hidden. It can be far outside the viewport.

`captureShot` delegates to `src/capture.ts` for viewport, full-page and
element images. All use `page.screenshot` at CSS scale with Playwright's
default caret hiding. No shot scrolls the page or calls a locator's
`screenshot`. The adapter uses ctrl's `wholePixelBound` to round `maxSide`
down to whole pixels. It always clips a full page to that bound on both
axes from the document origin. The browser trims the clip to the live page.
An element clip covers the whole pixels its observed box touches. Add each
ancestor iframe's origin and inset and, for a document clip, the observed
scroll before rounding the near edges down and the far edges up. The size
of that rectangle before clipping to the bound is `whole`.

An element wholly inside the viewport uses a plain clip. In Chromium that
clip and the viewport shot send no `resize` event. A full-page shot and an
element clip reaching outside the viewport use `fullPage`. Playwright
captures beyond the viewport only when the page is larger than its viewport
in width or height. Only then does Chromium send a `resize` event. It can
send one or two. The adapter reports whether any were sent. It dispatches
no event and resizes nothing itself.

One page read after the image reports the main document generation, scroll
position, viewport size and the page's full size as the browser measures it
for a full-page shot. Keep each finite number independently. Only Chromium
shots with `fullPage` also call `readCaptureFacts` once before capture.
The adapter compares page and viewport sizes before and after the image.
It uses the emulated viewport when set, otherwise the viewport from each
read. If both reads show a larger page, `resizeEventSent` is true. If both
show it fits, the flag is false. If the answers differ or a required size
is missing, the adapter omits the flag. A failed first read still allows
capture. On an engine other than Chromium the adapter omits the flag for
every target.
For each side of a full page, `whole` uses the image size below the bound
and the larger of the image size and the page reading at the bound. A
missing reading at the bound leaves `whole` unknown.
For a viewport clip, `covers` starts at the clip's origin plus the scroll
read after the image. A document clip keeps its document origin. The core
lists missing facts and incomplete pairs in `notCompared` and still compares
the other facts. A failed read after capture leaves an observation's image
intact without a comparison and leaves a viewport clip without `covers`.
A requested shot then returns `not-taken`, `place-unknown` if the image
passed the size check.

## Read First

- `package.json`
- `src/adapter.ts`
- `src/remote-connection.ts`
- `src/action-validator.ts`
- `src/session-refs.ts`
- `src/binding.ts`
- `src/target-check.ts`
- `src/action-budget.ts`
- `src/element-resolver.ts`
- `src/observation.ts`
- `src/tree-reader.ts`
- `src/enrichment.ts`
- `src/page/`
- `src/accessibility.ts`
- Relevant `src/__tests__/*.test.ts`

## Commands

- Test: `pnpm --filter @vostride/agent-qa-web test`
- Typecheck: `pnpm --filter @vostride/agent-qa-web typecheck`
- Build: `pnpm --filter @vostride/agent-qa-web build`
