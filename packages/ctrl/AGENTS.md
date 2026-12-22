# agent-qa package instructions: @vostride/agent-qa-ctrl

## Scope

This package is the model-free control core of agent-qa. It sits below the
runner and above the platform adapters, and holds what the run loop and the
adapters share.

- It imports no model package (`ai`, `@ai-sdk/*`, `@vostride/agent-qa-model`),
  in sources or tests, and never calls a model provider. Its dependencies are
  `@vostride/agent-qa-schema` and `zod`. The core writes no frame or marker.
  Safety owns both and the sentence that explains the frame's posture.
  The core cannot import safety because safety imports `ai`.
- The package has three entries: the main entry, `./adapter` and `./testing`.
- The main entry holds key conversion, the tool registry with the bare action
  schemas and the grounding error, the storage-state port, the screen builder
  (`buildScreenState`, `renderScreenTree`, `plainTreeStrings`, `oneLineName`,
  `quotedName`, `webJson`, `stampCaptureMode`), the observation mask
  (`maskObservedValues`, `maskObservedTree`), deterministic grounding (the matcher, the gate
  `groundActionPlan`, `decodedStatedName`, row text, strict match, the
  stated-target check and the binding proposal), the pure compound helpers
  in `src/compound/` (the action metadata readers, fill re-read, desired state,
  the scroll loops, app-name resolution, the value mints, value assertions and
  saved-file comparison), `settle`, the abort and timeout helpers
  (`withAbort`, which observe and screenshot are raced through), and secret
  templates and redaction (`SecretStore`, `SecretRedactor`,
  `RunSecretRedactor`, `basicAuthorizationValue`). `SecretRedactor` masks a
  declared value as a tree prints it, using the string bodies from `webJson`
  for page text and `quotedName` for names. It also masks the value itself,
  its percent-encoded form and its plain JSON string body with and without
  percent-encoding. It never registers an encoded form of white space alone.
- The main entry also holds the session ref table (`src/ref-table.ts`,
  `createRefTable`). It issues a ref for a key its adapter composes, gives a
  key the same ref every time and never issues a number twice; it knows no
  page, frame or platform. `buildScreenState` takes the refs it is handed and
  numbers `e1..eN` itself when it is handed none, which the Android and iOS
  adapters rely on.
- An element may have no ref. It then carries the reason (`noRef`), has no ref
  map entry and prints no ref tag. The builder links structure by index
  (`hierarchy.parentIndex` and `childIndices`) on every platform, with ref
  links where both ends have a ref. A walk goes through
  `src/grounding/structure.ts`, and an element is identified by its place.
  Grounding returns `no-match` for a sole candidate without a ref. A search
  with `find` can return that element.
- The screen builder's module (`src/screen-builder.ts`) holds two grammars.
  `renderScreenTree(elements, metadata)` is the one an Android or iOS state
  prints. `renderStateTree(state)`, exported from the module and not from the
  barrel, picks by the state's platform: the web grammar for a web state, the
  other for any other. The web grammar is never chosen by which fields an
  element carries. `buildScreenState` sets a state's tree with it.
  A web line starts with the same fields as on every platform (role,
  name as a JSON string, ref tag and box). It then prints, in order,
  `[disabled]` and `[offscreen]`, the checked and selected marks,
  `[editable]` and the reason the element has no ref
  (`[no ref: zero size]`, `[no ref: no pointer input]` or a bare `[no ref]`);
  the expanded and pressed marks; `[focused]`, `[invalid]`, a heading's
  `[level=N]` and `[modal]` for a modal dialog; a link's `url:`, a
  `placeholder:`, what a field holds (`value:` with a value, `""` when empty,
  `not read`, `withheld` with whether it holds one, or a select's chosen
  labels), `valuetext:` and the `min:` and `max:` limits; then `text:`. A state
  mark prints in both of its values (`[checked]` or `[unchecked]`) and is
  absent when the state was not read, and `[checked=mixed]` or
  `[pressed=mixed]` stands in place of a mixed flag. A no-ref reason that
  `NoRefReason` does not name, as a state read back from a store can carry,
  prints the bare `[no ref]` (`webLineMarks` in `src/screen-builder.ts`).
  On every platform `lineHead` in `src/screen-builder.ts` collapses line
  breaks in a name to one space and prints the name as a JSON string.
  `src/printed-string.ts` defines that collapse in `oneLineName`, along with
  `webJson` and `quotedName`. It imports nothing.
  After that collapse, `webJson` escapes only double quotes, backslashes,
  C0 control characters, unpaired surrogates and U+0085. Android and iOS
  use `webJson` for names and `JSON.stringify` for row text. Web uses
  `webJson` for names and other page strings. The words agent-qa adds
  print bare. A limit prints bare only when it is a plain number.
  `quotedName(name)` prints a name outside the tree as the tree does.
  `plainTreeStrings(state)` returns the plain strings in print order,
  with the collapsed name first on its element's line. An empty name
  contributes no string to the line or the list.
  Page text: a run with no owner prints as a `- text "…"` line in place,
  before the element it comes before; a run whose owner is neither a row
  container nor an element with no child elements prints as a text line one
  level under its owner; a row container and an element with no child
  elements keep `text:` on their own line. An element prints `text:` or its
  runs as lines, never both, and prints `text:` when the state carries no run
  it owns. An element whose whole text only repeats its name prints it neither
  as `text:` nor as its runs' lines (`repeatsName` in `src/screen-builder.ts`),
  and nothing is cut.
  The tab list is a web tree's last block (`Tabs:`), one entry per tab by the
  tab tool's index from 0, with `[acting]` on the acting tab and the title, or
  `title not read`, before the address. Nothing of agent-qa's comes after page
  text in an entry. A text line and a tab entry are no elements: the header
  does not count them and they have no ref. The identity hash reads neither;
  the state hash reads them only as part of the tree string, and no hash reads
  `textRuns` or `tabs`.
- `maskObservedValues` (`src/mask-observation.ts`) renders a web state's tree
  again from the masked elements when a masked string differs from its
  original, and returns the state's own tree otherwise, as it does for every
  Android and iOS state. No tree string is ever masked. It masks values, chosen
  options, `valuetext` and `valuenow`; page text and a tab's title and address
  are not masked.
- The main entry also holds the control session. `createCtrlSession` builds a
  `CtrlSession` over one adapter, and `bindAdapter` builds an adapter with its
  one session, a `CtrlBoundAdapter`. A member config, the input of
  `buildMemberRunConfig`, the CLI's prepared suite and direct test, and the
  live editor hold that value and read the adapter off it; a field that needs
  the adapter alone, as a suite member binding's does for the live stream, is
  set from the value where it is built. The session observes with the settle
  its caller asks for, dispatches one action at a time and offers reads of
  retained observations, screenshots on request, download bytes and capture
  support.
  Each `dispatch` result carries a status, who decided it and its verification.
  Each observation gets an id from the session's counter. The session keeps
  every observation it returns by reference until `releaseObservations()`
  leaves only the latest (`KEPT_AFTER_RELEASE` in `src/session/retained.ts`).
  `retained(id)` returns the original object or `undefined`.
  `forgetObservations()` drops all of them without resetting the counter.
  The loop is the only production caller of the session's `observe`.
  Retention has no cap, so a caller that never releases or forgets keeps
  everything.
  For a verb the catalog has, before its one debit, `dispatch` runs the gate
  (`groundActionPlan`), the stated-target check and the row decision
  (`src/session/grounding.ts`) on the screen its caller hands in, or else on
  the session's latest observation, then the coordinate rule
  (`src/session/coordinates.ts`). The dispatch context's optional
  `nameAsShown` tells how the caller showed a name. `dispatch` hands
  that function to the gate and to the stated-target check.
  A dispatch with neither screen grounds
  nothing and goes to the adapter, whose own half of the check still runs; no
  production caller dispatches without a screen. A ref not on that screen
  comes back as the stale-binding result,
  `ref-unresolved`. The gate's other refusals (`descriptor-invalid`,
  `descriptor-ambiguous`, `descriptor-unresolved`,
  `coordinates-out-of-bounds`), the stated-target check's `target-mismatch`
  and the coordinate rule's come back `refused` with no fresh observation,
  and none of them is debited. `judgeStatedTargets` in
  `src/session/grounding.ts` reads a field's value as its name on Android
  and iOS. On web the check keeps them separate, as the tree does.
  In `src/grounding/stated-target.ts`, `judgeStatedTarget` checks a name
  as stated. Only if it finds a mismatch does it retry the name with
  `decodedStatedName`. It drops the name reasons only if that spelling
  agrees. Where name reasons remain and the caller handed `nameAsShown`,
  the check reads the element's name as shown, with its line breaks
  collapsed first, and drops the name reasons only when the name, as
  stated or decoded, is that whole name as shown: the same text once
  white space and case are folded, with nothing stripped. A name that
  is part of it, or differs by a word or a number, is judged against the
  element's own name. A decoded spelling is a second spelling only when the key
  the caller compares by is nonempty. `decodedStatedName` requires the
  caller's key function. The matcher and the stated-target check pass
  `normalizeAccessibleName`. The stated-target check also requires a
  word in the decoded spelling.
  The role and row checks stand. `renderTargetMismatch` quotes
  names and rows with `webJson`. It takes a function its caller applies
  to each name and row after the line breaks are collapsed and before
  the cut. The session hands it its redactor's and masks the finished
  sentence once more, so a refusal's text is masked in the spelling it
  prints in.
  The session's `reportRefMiss` answers a ref miss a caller found by itself,
  naming the ref that missed. In agent-qa that is an Android or iOS adapter's
  error text (`Unknown ref "…"`, `resolved to N elements`), which the loop
  reports. Those adapters raise the first before any input; the second is
  taken to be raised before input too, which no test proves. The web adapter
  raises neither for an action that names a ref: it refuses with a typed
  block. Every binding block an adapter writes, and a reported ref miss, come
  back `refused` with a fresh observation and a proposal, or the reason there
  is none; nothing is sent a second time. The proposal's row is compared by
  the lane's stated row words where they name exactly one row element of the
  planned observation, counted by element, and that row is the target's own,
  and by the whole row otherwise, which is always the case for identical
  rows. The same words go to the adapter in `ExecuteOptions.statedRowWords`,
  exported through `./adapter` only, for those lanes alone. The refusal reads
  `stale-ref` with its cause (a new document, a detached frame, an element
  that is gone or one that changed), or `ref-unresolved` for a ref the
  adapter's session never issued, a ref the gate cannot find and a reported
  ref miss. The stored block keeps the adapter's outcome, one of five values.
  An adapter's blocked target comes back `refused` as `target-blocked`, with
  the block's reason as `cause` and no fresh observation or proposal, and is
  debited as an action, as a stale ref is. The core cuts that block's blocker
  once the adapter's whole result is masked: its name to `APP_TEXT_CAP` (200)
  and its role to `BLOCKER_ROLE_CAP` (40), both declared in
  `src/session/app-text.ts` and read by the loop's blocker line too; every
  other field stays as the adapter wrote it. The row texts of a binding block
  and the observed row of a `target-mismatch` are cut to `APP_TEXT_CAP` as
  well. Every verb has a route, and a verb only the loop answers, or `openApp`
  on web, is refused before any adapter call. An action whose verb the catalog
  lacks is debited once and refused as `unknown-verb` before anything is
  grounded, observed or sent.
  The coordinate rule: a coordinate action (`tapCoordinate`, a `multiTap` or
  `pinch` that carries `x` and `y`, a `swipe` in `mode: 'path'`) is refused
  when its context carries no observation id
  (`coordinate-observation-missing`), an id that is not the session's latest
  observation (`coordinate-observation-stale`) or no transform
  (`coordinate-transform-missing`). The core reads the transform's presence
  and converts nothing.
  `dispatch` does not race the adapter. On an abort it waits up to
  `ABORT_SETTLE_BOUND_MS` (2 000 ms, in `src/session/dispatch.ts`) for the
  adapter's own result, through `settleOnAbort` (`src/abort.ts`), and uses a
  result within it. A signal already aborted when the send is reached makes
  no adapter call and reads `refused`, `cancelled-before-input`, as does an
  adapter's `cutShort` block that says no input was sent, unless the action's
  own bound cut it, which is `failed`. `outcome-unknown` is produced when an
  action was cut short after input may have reached the app, or when the
  adapter did not settle within the bound after an abort, or rejected after
  it. Android and iOS ignore the signal, so an aborted mobile action holds the
  step up to the bound.
  The session never decides what to do next and never judges a step.
  `src/session/` holds `session.ts`, `dispatch.ts`, `grounding.ts`,
  `coordinates.ts`, `observe.ts`, `retained.ts`, `unchanged.ts`, `shot.ts`,
  `status.ts`, `stale-binding.ts`, `verb-routes.ts`, `operation-evidence.ts`
  and `app-text.ts`.
- The `./adapter` entry holds what a platform adapter needs: the
  `PlatformAdapter` port with its action, result, config and capability types,
  the console, network and accessibility entry types, remote leases, the remote
  session registry and refusal memory, the snapshot live stream, and the remote
  heartbeat.
- `undoMemberLeaks` and `startFreshAttempt` are optional operations of the
  port, and their types (`MemberLeakUndo`, `FreshAttemptHooks`,
  `FreshAttemptResult`) are exported through `./adapter` only. The loop and the
  session never call them. A session built once per adapter stays valid across
  a fresh attempt: build no second one.
- The `./testing` entry holds what tests share: the screen fixtures
  (`makeScreenState`, `makeInterimNodes`; `makeScreenState` takes its tree
  from the renderer), the screen conformance cases
  (`screenConformanceCases`) and the session workflow case
  (`runSessionWorkflow`). The workflow case takes a session its caller built,
  observes, dispatches the action the caller picks from that observation,
  observes again and dispatches an `assertValue` check, and throws a plain
  `Error` when any step does not hold. It imports the session's types only and
  never builds a session.
- Import the `PlatformAdapter` port from `./adapter`. It is the only path that
  exports it; the main entry exports nothing from `adapter/` or `testing/`.
- The run loop reaches a platform adapter only through a `CtrlSession`, and
  nothing in its import closure names `./adapter`.
- The session calls the optional `fullTreeOf` and `observationFactsOf` with
  the exact state that settle returned, before masking. `fullTreeOf` gives
  the whole snapshot tree. `observationFactsOf` gives the reader, frame
  facts and any window measurements the adapter reports in `measured`.
  Only the returned observation gets an id. Settle's inner polls get none.
- The envelope lives on `CtrlObservation`, outside `ScreenState`, both hashes
  and every cache key. It gives the id, tree capture time (`capturedAt`),
  `refMode` (`stable` on web, `per-observation` on Android and iOS), viewport,
  `settled`, `unchanged` and `loaded`. It includes `reader` and `frames` when
  supplied and `notLoaded` for a partly loaded tree. `measured` holds only
  the finite values the adapter read alongside the tree for `scrollX`,
  `scrollY`, `viewportWidth` and `viewportHeight`. Adapters that report no
  measurements, including Android and iOS, omit the block. The state keeps
  its own numbers, including defaults.
  An image shares the tree's id and adds `imageCapturedAt`, a `transform`
  when its size is known and `imageComparison` when the adapter read the
  page after capture. Omit unavailable fields. Of the envelope, only the id
  and any image mismatch reach run evidence. The dispatch status, decider
  and verification stay out.
- `imageComparison` compares the main frame's generation and the scroll and
  viewport pairs with the readings after the image. The tree's pairs come
  only from `measured`. A missing generation or a pair missing either number
  on either side goes in `notCompared`. The core still compares the other
  facts and lists differences in `differs`.
- `src/session/unchanged.ts` compares the last observation the session returned
  with the new one. The identity hashes, tree strings, each element's text,
  value status and masked value strings, text runs, tabs and both scroll
  offsets must match. The core compares the scroll offsets as numbers
  outside both hashes. If either offset is missing from `measured` on
  either observation, the scrolls cannot match. The core uses the state's
  offsets only when the adapter omits `measured`. Even on a match the
  session returns the whole observation with a new id, `unchanged: true`
  and the previous id in `sameAs`.
- `boundedTree`, `read` and `find` are pure reads in `src/reads/`. They call
  neither adapter nor model. They refuse an unknown or expired id with
  `observation-not-retained` and answer from an older retained observation
  with `latest: false`. A caller's id, ref or run handle in a refusal and
  the query on the first line of a `find` report pass through
  `redactSecretValue` with every redactor the session holds. The session
  keeps each redactor supplied to `observe`, `dispatch`, `reportRefMiss` or
  a read request for its lifetime. Neither `releaseObservations()` nor
  `forgetObservations()` drops one. Earlier masks still apply when a later
  request supplies none. The set has no cap, so reuse a redactor or start
  a new session.
  `combineRedactors` in `src/secrets.ts` gives the session one redactor
  for `boundedTree`, `read`, `find` and `screenshot`, or none for an empty
  set. Each redactor sees the original words independently. If none changes
  them, the echo keeps them. If all that change them agree, it uses that mask.
  Two different masks give `[withheld]`. Lookups use the words as sent.
  The observation's own content keeps the masking it received at capture.
- `src/reads/in-view.ts` places a web box in the viewport through each
  enclosing iframe, adding its origin and inset and clipping to its box.
  The bounded view, `find` and element shots use the same `hasArea` test.
  Both width and height must be positive. For placement, an element with
  no box or a box with no area uses its nearest ancestor whose box has
  area. With no such ancestor or a missing iframe box it stays in view.
  Android and iOS use `state.visible` and place only `false` outside. No
  platform uses `regionOf` for this test.
- `src/reads/bounded-tree.ts` keeps page order and nesting. It prints the
  whole tree's lines for in-view elements and their ancestors, with boxes
  only on request. Each off-screen run becomes one summary in place with
  the handle `r<first>-<last>` (inclusive element indices from zero). There
  is no default cap. A requested character cap gives content priority over
  summaries. Only a collapse or cut calls the supplied `save` function with
  the full tree. `src/reads/read.ts` returns the original lines with boxes
  for a subtree by ref or a run by handle.
- `src/reads/find.ts` searches the whole observation or a subtree, including
  content a view collapsed. A name with an optional role uses the same
  ladder as descriptor grounding. The query takes the same optional
  `nameAsShown` as the dispatch context. `rungForStatedName` in
  `src/grounding/matcher.ts` tries a raw name as stated, then decoded,
  then as the caller showed it. Each spelling gets every rung until
  one matches. A pre-normalized key is compared literally only.
  The main entry exports `decodedStatedName` in
  `src/grounding/stated-name.ts`, which reads a JSON string body.
  Only if both spellings of a raw name miss and the caller supplies
  `nameAsShown` does the matcher collapse line breaks in each element's
  name as a tree line does, then apply the function. It compares the
  name as stated and then decoded with those names as shown. Two
  buttons that fit stay ambiguous. The function is applied to names only.
  The stated-target check compares a stated row with the row's own text.
  ctrl names no marker and no frame.
  A name with nothing to compare skips the substring step, a decoded
  spelling with an empty key is skipped entirely, and a name stated
  empty can still match an unnamed element at either exact step.
  The extra spellings serve only for comparison. The report echoes
  the query as stated. A role alone filters directly. Text searches plain
  names, text and masked values by `contains` (ignoring case and folding
  whitespace) or `exact`. It compiles no pattern and computes no row text.
  Each match includes its line, its containers' lines and viewport placement.
- `CtrlCoverage` in `src/reads/coverage.ts` reports the scope, what a match
  limit or cap left unsearched and what loaded. A failed or unreachable
  frame in the scope makes it `partly-loaded`. The scope's own frame counts
  once, including the main document. Frames beside or above it do not count.
  Unread nodes, busy regions and declared item, row or column counts that
  are unknown or exceed the number shown also make a scope `partly-loaded`.
  A bounded view reports collapsed runs and cuts separately. Loading is
  `not-reported` if the scope's element has no node in the whole tree or
  if the whole tree or frame facts are missing, as on Android and iOS.
  Never guess from scrolling or spinners. Only a `loaded` scope with an
  empty `notSearched` can support `absent: true`.
- `screenshot(request)` takes a new image using a retained observation's id.
  The session asks the adapter's optional `captureShot` for the viewport,
  the full page or an element by ref. The default `maxSide` is 8,000 image
  pixels per side, CSS pixels on web. `wholePixelBound` in `src/image-size.ts`
  rounds `maxSide` down to whole pixels. The `./adapter` entry exports it
  alongside `imageSizeOf`. The session refuses a non-finite bound or one
  below a pixel as `bound-invalid` before capture. It passes the whole
  number to `captureShot`. A full page is always clipped to that bound.
  Before returning a requested shot as `taken` on any adapter, the session
  uses `imageSizeOf` to check the dimensions in the image's own header.
  An unreadable size gives `not-taken`, `size-unknown`. If either side
  exceeds the bound, the result is `not-taken`, `bound-unsupported` with
  the image's `size` and the whole-pixel `maxSide`, without the image.
  `covers` gives the document rectangle in the image,
  `whole` the size before clipping and `partial` whether any part was cut.
  On web, the transform maps image pixels to viewport coordinates by
  subtracting the scroll read after capture from the origin of `covers`.
  That read supplies the full page's size for each side at the bound.
  If it cannot place or size an in-bounds image, the request returns
  `not-taken`, `place-unknown`.
  The adapter's optional `resizeEventSent` sets `pageSaw` to `resize-event`
  for true and `nothing` for false. If the adapter does not say or has
  no `captureShot`, `pageSaw` is `not-reported`.
  An element shot needs the element's own box. The session refuses it as
  `box-unknown` before capture if the box is missing or has no area, an
  enclosing iframe lacks a box or inset, or `measured` lacks either scroll
  offset. A borderless, unpadded iframe has a zero `read.inset`. A missing
  inset means the frame's own record was unread. The view then uses the
  origin alone.
- Without `captureShot`, the session uses the adapter's `screenshot()` for
  the viewport and refuses other targets as `unsupported`. The transform
  scales the native image size from the header to the viewport size.
  The core cannot crop or shrink that image. `observe` keeps the image
  and capture time even if the image exceeds the bound or its size is
  unknown. In the latter case it omits the transform.

## Read First

- `package.json`
- `src/index.ts`
- `src/session/session.ts`
- `src/ref-table.ts`
- `src/adapter/index.ts`
- `src/adapter/platform.ts`
- `src/testing/index.ts`
- `src/ownership-contract.ts`

## Commands

- Test: `pnpm --filter @vostride/agent-qa-ctrl test`
- Typecheck: `pnpm --filter @vostride/agent-qa-ctrl typecheck`
- Build: `pnpm --filter @vostride/agent-qa-ctrl build`
- Workspace packages resolve each other from `dist`, so a bare package test
  runs against whatever was last built. Test ctrl with the schema package
  rebuilt with `pnpm exec turbo run typecheck test --filter=@vostride/agent-qa-ctrl`.
- A dependent package sees an edit here only after ctrl is rebuilt. Check one
  through turbo, which rebuilds ctrl first, for example
  `pnpm exec turbo run typecheck test --filter=@vostride/agent-qa-runner`.
