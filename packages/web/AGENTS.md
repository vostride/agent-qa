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
read left without an element: one that has nothing located inside it, and one
the walk could not place through a located descendant. A lookup has a short
bound of its own, 2 s or the caller's bound where that is shorter, so an element
that left the page after the snapshot costs an observe that bound and leaves its
node unread. A field's own text child, which is its value as Playwright prints
it, names nothing and folds nowhere. A control named from content that
Playwright leaves unnamed is named by its own text, which folds nowhere either.
A password field's value is withheld: the page read returns only whether it
holds one.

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
enumerable, and only on such a document. Each of the four page functions that
read a generation holds the whole read in its own body and never throws for it.

Before any input `src/binding.ts` checks every ref an action names: the
session's entry, its page and attempt, one re-capture, the frame's generation
read after it, then role, name and row; a scroll's container gets all but the
last. What it cannot confirm is refused with a typed block and nothing sent.
A re-capture that rejects on an open page is refused as a new document; on a
closed page the check fails as any call on that page does.
Refs resolve through `page.getByRef()` on a native ref the session stored, and
through nothing else. Aria tracing is never turned on.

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

## Read First

- `package.json`
- `src/adapter.ts`
- `src/remote-connection.ts`
- `src/action-validator.ts`
- `src/session-refs.ts`
- `src/binding.ts`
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
