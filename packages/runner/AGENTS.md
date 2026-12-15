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
carries a target. It hands the turn's dispatch the screen it planned on, its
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

The web planner prompt holds `WEB_TREE_LEGEND`, as a block between the rules
and the closing line, and `WEB_STATED_TARGET_PARAGRAPH`, both in
`src/loop/prompts.ts`. The Android and iOS prompts hold neither, keep the
shared `STATED_TARGET_PARAGRAPH`, and are held from `Rules:` to their end by
two golden files (`android-planner-rules.txt` and `ios-planner-rules.txt` in
`src/loop/__tests__/fixtures/`). `buildVerifierStableTier()` takes no argument
and holds a block on reading a web screen state. `WEB_TREE_LEGEND` and the
verifier's block on reading a web screen state (both in `src/loop/prompts.ts`)
say that text inline markup splits, such as emphasis, code or a superscript,
prints with a space at each split, and the verifier's block says to quote that
text as printed, and to quote from one string at a time, since a plain quote
that runs from one quoted string into the next, on the same line or the line
after it, is not found. The judge's and the extractor's tiers
(`src/loop/verifier.ts`), and the `capture: ai` prompt for a web screen, hold
`WEB_SCREEN_MARKS_SENTENCE`. The verifier's two screen sources hold, beside the
screen text, the plain strings ctrl's `plainTreeStrings` gives, imported from
`@vostride/agent-qa-ctrl` directly; the citation search
(`src/loop/requested-conditions.ts`) stays a substring search. The parts of a
source are joined by the unit separator (`\u001f`) between two line breaks,
which the search does not collapse (`screenSource` in `src/loop/prompts.ts`),
so a quote that spans two parts is not found; inside the screen text a line
break still collapses, so a quote may run across two of its lines. A regex
capture (`src/variables/extractor.ts`) runs its pattern over the tree as
observed.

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
