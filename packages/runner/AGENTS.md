# agent-qa package instructions: @vostride/agent-qa-runner

## Scope

This package owns the step loop with the planner and the verifier, the run
layer, run result and trace DTOs, and the read-only `KnowledgeHintReader`
contract used by runner execution. It stays provider-neutral and
storage-neutral.

The loop holds a `CtrlSession` and a settle policy on its ports and has no
adapter port. It observes and dispatches through the session it is handed
and takes an image only with an observe. The settle policy and its default
are in `src/loop/settle-policy.ts`.
The member runner reads the adapter of its config's `bound` value, the adapter
bound with its one session, for its own direct calls (navigate, the `capture:`
observe, the device-log poll, the log drains, the recording's start and stop,
and the disconnect flags), and hands the loop that value's session. After a
stale-binding result the loop plans once on the observation the session
returned, observes nothing itself before that turn, and never sends an action a
second time.

The loop builds no gate or stated-target refusal of its own. It reads the pure
gate for its own record on a cached replay and on an out-of-turn plan that
carries a target. A name as shown is the name as the model read it.
`nameShownWith(mask)` in `src/loop/displayed-name.ts` returns the function
ctrl takes as `nameAsShown`: `displayedName` with the run's mask, then
safety's `escapeAppObservedDataMarkers`. The loop builds it once a step from
the run's redactor and hands it to every dispatch and to the gate it reads
for its record. The planner's in-turn gate builds it from
`StepContext.observedTextMask`, the mask its observation was framed with,
and a planner handed no mask gets the rewrite alone. If the name as stated
and the decoded name both miss, a name copied from a masked screen can
still ground. Two elements shown alike stay ambiguous and nothing is sent.
The loop hands the turn's dispatch the screen it planned on, its
stated targets, the id of the observation it planned on and a transform
(`src/loop/input-transform.ts`), and records what `dispatch` returns. It calls
`reportRefMiss` only for a failed result whose error holds one of the two
mobile error texts. After a blocked target or an unknown outcome the planner
reads a block of its own (`src/loop/blocked-target.ts`), the reason and nothing
else, never under the failure heading. The loop writes an action the adapter
received to the step record and the sub-action record before the step ends.
It does so even if the step is cut short as the dispatch returns, during
the verify observe or the verifier's call, or once the verifier has answered.
In the later cases it includes the annotation the turn built, and the step's
message stays the abort's own. A stale ref whose fresh observation is cut
short, and a mobile ref miss whose report's observe is cut short, leave no
result to record. On web,
planner rules 9 to 11 name no coordinate tool: an element with no ref is
reached through a parent or sibling that has one, or the step ends as
infeasible (`elementTargetingRules(platform)` in `src/loop/prompts.ts`).

The web planner prompt includes `WEB_STATED_TARGET_PARAGRAPH` and puts
`WEB_TREE_LEGEND` between the rules and the closing line. Both live in
`src/loop/prompts.ts`. The Android and iOS prompts hold neither and use
the shared `STATED_TARGET_PARAGRAPH`. In every planner prompt, rule 24
(`observedDataRules`) is the last group in `buildRules`. It includes
safety's `APP_OBSERVED_DATA_MEANING`. The two mobile goldens
(`android-planner-rules.txt` and `ios-planner-rules.txt` in
`src/loop/__tests__/fixtures/`) cover the prompts from `Rules:` to the
end, including rule 24.

Every screen a model reads goes through `framedScreen(text, mask)` in
`src/loop/prompts.ts`. The mask is a required parameter, so every caller
chooses one. A builder handed no mask passes `asObserved` from the same
module, which returns the text unchanged. `framedScreen` applies the mask
first and frames the result. Every other frame the loop writes goes
through `framedText(text, mask)` in the same module, which masks the
whole text and then frames it, and `framedScreen` calls it. The action
lines are framed with `asObserved`, since each line's target is already
masked as one piece. `textAsFramed(text, mask)` gives a citation part
the same mask and the frame's marker rewrite, without the frame's two
lines. No other source under `src/loop` calls safety's
`wrapAppObservedData` or `escapeAppObservedDataMarkers`, except
`src/loop/displayed-name.ts`, which builds a name as shown.
The loop sets `StepContext.observedTextMask`
from the run's redactor once per step, so the planner's observation is
masked before it is framed. The final middleware still masks every
prompt leaf afterward.
The planner's observation stays the second-to-last message.
The verifier frames its two screens separately, with or without a step
record. The loop supplies the run's redactor through `Verifier.verify`.
`LLMVerifier.verify` passes it on as the trailing mask of
`buildVerificationPrompt`, so both screens and the limits lines are masked
before they are framed. The loop masks the record's other application
text when recording it. The builder masks an action line's target alone,
so a fill action keeps its template. Every line of the record's operation
evidence, reads and carried sections is masked whole, with the runner's
own prefix, before its 300-character cut, for the request and for its
citation part alike, the lines of reads the request does not show among
them, and each section is masked once more as it is framed. The operation
evidence in the planner's history is masked whole after it is rendered.
So is the operation evidence of a request built without a record, and its
citation part.
The text of an `extractAI` read is masked once more after its values are
joined. The options of `judgeClaim` and `extractData`
carry the mask the loop supplies from the run's redactor. In
`src/loop/verifier.ts`, `observedScreen` masks the optional `URL:` line
and the tree together before framing them under `Observed screen:`.
For `capture: ai`, `buildExtractionPrompt` takes a trailing mask. Through
`VariableExtractor.extract` the member runner fills it from its config's
redactor. `LLMVariableExtractor.extract` passes it on to the builder, which
masks the screen text before framing it. Headings stay outside.
The raw URL on the `Current page:` line inside the frame gets the same
mask as the tree. Empty screen text prints `(none)`. The frame expresses
a posture. It tells the model to treat observations as data.

`buildVerifierStableTier()` takes no argument. Its second line holds
`APP_OBSERVED_DATA_MEANING`. The judge's and extractor's tiers in
`src/loop/verifier.ts` and the `capture: ai` prompt use the same sentence.
The judge and extractor also include `WEB_SCREEN_MARKS_SENTENCE`,
as does `capture: ai` on web. That sentence, `WEB_TREE_LEGEND` and the
verifier's block on reading a web screen in `src/loop/prompts.ts` say
that names, page text and values are JSON strings. The legend and block
explain that inline markup such as emphasis, code or a superscript splits
text with a space at each split. The verifier asks for that text as
printed and for plain quotes from one string at a time.
A plain quote that crosses from a name into the next string fails to
match even when both strings appear on the same line.

Outside the tree, an observed element's name comes from
`src/loop/displayed-name.ts`. `displayedName(name, mask)` masks the name
as observed, collapses its line breaks with ctrl's `oneLineName` and
masks it again. `printedName(name, mask)` quotes that with ctrl's
`quotedName` and masks the result once more, so a name is masked in the
spelling it prints in.
The step record's action line (`actionLine`), the `Action taken:` line
(`verifierActionLine`) and the stale-binding element print `printedName`.
The control limits and the blocker fold the displayed name as before,
and the open-dialog reason prints the recorded name, each quoted and
then masked again. A framed text that holds none of the planner's
arguments is masked whole just before its frame, whether it holds the
stale-binding element lines, the blocker line or the limits lines.
An action line holds the planner's arguments, so only its target, the
role and the printed name, is masked as one piece.
A cut is made on text already masked in the spelling it is cut in.
The 300-character limit applies to the whole action line. A blocker's
name and a stale-binding row are cut at 200 characters before the quote.
The stale-binding row goes through `webJson` after masking and cutting,
and the block's last mask follows. The verifier's
`applyDialogGuard` in `src/loop/condition-guards.ts` settles accounts
in three steps over all open dialogs. First, each account is compared
with each dialog's name, both masked and folded. Dialogs whose own names
are equal once white space and case are folded share one account. Where
one account fits several different names under the mask, it answers for
the name it states as the application has it, folded and with no mask,
and otherwise for the first of those names, in the order the dialogs are
open, that has no account yet. Each other name needs an account of its
own, and a second account with the same words can take the next name in
this step. An unnamed dialog takes an empty name
or its role word only here. Next the guard tries accounts that name no
dialog as stated, decoding them with `decodedStatedName` and comparing
them with the remaining real names. It passes its own folded key to the
decoder, so a dialog named by a bracketed number still matches its name
as printed. Last, only an account that names no real dialog in either
spelling can match a name as shown. The guard takes that name from
`nameShownWith(mask)` in `src/loop/displayed-name.ts`, called on the name
with its line breaks collapsed, as ctrl's matcher calls it, and then
folds case and whitespace. It tries this for every named dialog the first
two steps left without an account. At the decoded
and printed steps an account answers for one dialog. Dialogs take the
first matching account in the order they are open. A dialog left
unaccounted for blocks the step.

`buildVerifierCitationSources` in `src/loop/prompts.ts` takes each part
the prompt frames through `textAsFramed`, so a citation can match the
text as printed. The screen text, the limits lines, the operation
evidence, each read's line and each carried line are masked with the
request's mask before their markers are rewritten, and the action lines
keep their target's own mask and take the rewrite alone. So the search
finds a line with a replacement as the request printed it.
The plain parts keep the application's own text and the search masks
them when it compares.
No source includes the frame's own marker lines.
Each source is a list of parts (`SourcePart` in `src/loop/source-parts.ts`),
and nothing joins the parts into one string. The `read` source has one part
for each read the request shows, and each part names its read by its place
in the record's reads. The line that says more reads were omitted is a part
that names no read, and a read the request does not show has no part a
quote can be found in. The `carried` source has one part for each carried
line. The `action` source has the lines the request shows as one part,
because nothing ties a citation to a single action or evidence line, and
each plain name as a part of its own. A screen source has the screen text
as one part, the limits lines as one part and each plain string as a part
of its own. The request keeps its line breaks.
The search in `src/loop/requested-conditions.ts` folds and masks each part
alone, so a quote is found only when a single part holds it.
One function there compares a quote with a part: the text folded, folded
and then masked, and masked and then folded, each against the quote taken
the same way.
`judgeConditions` returns, for every citation the verifier wrote, the
source it was found in and the reads whose parts hold it.
The builder also hands the search the line of each read the request does not
show: once a quote is found in the `read` source, the same function is run
over those lines, and each read whose line holds the quote is named as well.
The saved path's report marks in `src/loop/index.ts` name their read,
and the saved path reads that answer.
`applyNarrowedGuard` and `applyVisualGuard` in `src/loop/condition-guards.ts`
read the same reads, so nothing compares a quote with a line a second time.
When a met condition's found citation belongs to a report, the saved
path ends before the first such report, so a rerun reads it live.
When a met condition cites the `read` source and the runner cannot find
the quote, or only the line on omitted reads holds it, the saved path
ends before the first report of the step. Both rules read every citation
the verifier wrote for the condition, and the verdict stays as the judge
decided it. The quote the evidence records is masked before the fold and
after it, by `recordedText` in `src/loop/recorded-text.ts`, and cut to 300
characters. It is never compared.
Every other text of a verdict that the evidence records goes through the
same function: a condition's quote and reasoning, the step's words, a
verifier's error, the phrase of an admission, an open dialog's name, a
guard's reason, and an unverified ending's quote and reason.
Every reason a guard writes passes `demote`, which puts the assembled
reason through that function before it cuts it, so a join of pieces that
were masked one by one cannot spell a declared value.
The coverage check compares the step's words and a condition's quote as
that function returns them.
A whole line copied from the request can miss because the `read` source
omits the planner's expectation from an `assertValue` read unless it passed
with `equals` or `contains`, and records an `assertAI` judged false as
`judged false` without its claim.
The reason for a narrowed assertion keeps the earlier read's masked line
from the request before framing.
Both screen sources include the plain strings and names from
`plainTreeStrings`, imported directly from ctrl. For a step record the
`action` source takes `actionNames` from `renderCitationRecord`, one plain
name for each named element whose action the request lists. A plain name
is `displayedName` of the element's name, with the mask the request was
built with. A line whose target the last mask changed gives no plain name.
An omitted action supplies neither a line nor a name. Where the request cuts a name,
the citation line and the plain name stop at the same place. The plain
form drops a half escape and keeps a whole escape. A name with no text
left gives no plain part. Plain strings, plain names and the unframed
`Action taken:` line keep the application's original markers. The search
collapses line breaks within a part, so a quote can span lines within the
screen text but cannot span parts. A quote that holds the unit separator
(`\u001f`, `SOURCE_PART_MARK` in `src/loop/source-parts.ts`) is never found
in any source, so a name that holds it is citable as printed with its
escape, while a read, a carried line or an evidence line that holds it
prints it raw and cannot be cited whole.

A regex capture (`src/variables/extractor.ts`) runs its pattern over the tree
as observed.

A suite's attempt loop is in the run shell, over consecutive members that
share a fail-fast group and a lane, which run again from the first while the
host's `RunConfig.groupAttempts` gives retries. A single test's attempt loop is
in the member runner. `mayStartAnotherAttempt` (`src/run/retry-rule.ts`) is
the only place that decides, for both loops, whether another attempt may
start: add no second comparison. A member that passed in every attempt of a
suite carries no retry count; only the member that failed earlier does. The
runner calls neither `undoMemberLeaks` nor `startFreshAttempt`: a host calls
them, and the member runner's direct adapter calls stay the ones listed above.
A result's top level is its last attempt, and `earlierAttempts` keeps every
attempt before it, with the result of each one the member ran in and that
attempt's video settled on its own outcome.

The `PlatformAdapter` port and the model-free modules live in
`@vostride/agent-qa-ctrl`, and the runner imports them from there. Its barrel
re-exports the names that moved, by name, as a temporary bridge: no new ctrl
name joins it, and it goes once no package imports a moved name through the
runner.

`executeStep` in `src/loop/index.ts` keeps every observation available through
verification. Its `finally` calls `session.releaseObservations()` even if the
step throws, leaving the latest observation. The loop uses the whole tree.
It never calls `boundedTree`, `read` or `find` on the session and ignores
`unchanged`.

`VerifierStepRecord.observations` in `src/loop/step-record.ts` lists each id
in order with its purpose (`plan`, `stale-binding`, `verify` or `ending`).
The renderers omit the list. A sub-action's `observation` in run evidence
names the observation it acted on. `EvidenceRecorder.recordConditionVerdicts`
takes a judgment's verdicts and its observation in one call. If the last
judgment read a screen, the step's `verifiedObservation` names the observation
that supplied its tree and optional image. A judgment made with no screen
clears `verifiedObservation` and any earlier judgment's mismatch. This applies
to a timeout, cancellation, an unresolved judgment or an ending whose observe
failed. The loop records a `mismatch` beside either id only when the image
comparison has entries in `differs` or `notCompared`. It never retries or
changes the verdict because of a mismatch.

`fullFrameSaver` in `src/loop/evidence.ts` supplies the callback that masks a
bounded view's full tree and saves it as an `aria` document in the run's
evidence store. The loop never calls it.

## Read First

- `package.json`
- `src/index.ts`
- `src/knowledge-hint-reader.ts`
- `src/result.ts`
- `src/ownership-contract.ts`

## Commands

- Test: `pnpm --filter @vostride/agent-qa-runner test`
- Typecheck: `pnpm --filter @vostride/agent-qa-runner typecheck`
- Build: `pnpm --filter @vostride/agent-qa-runner build`
- A bare package test runs against the last-built `dist` of ctrl and the
  other dependencies. Check through turbo, which rebuilds them first:
  `pnpm exec turbo run typecheck test --filter=@vostride/agent-qa-runner`.
