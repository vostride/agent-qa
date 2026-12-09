# agent-qa package instructions: @vostride/agent-qa-ctrl

## Scope

This package is the model-free control core of agent-qa. It sits below the
runner and above the platform adapters, and holds what the run loop and the
adapters share.

- It imports no model package (`ai`, `@ai-sdk/*`, `@vostride/agent-qa-model`),
  in sources or tests, and never calls a model provider. Its dependencies are
  `@vostride/agent-qa-schema` and `zod`.
- The package has three entries: the main entry, `./adapter` and `./testing`.
- The main entry holds key conversion, the tool registry with the bare action
  schemas and the grounding error, the storage-state port, the screen builder
  (`buildScreenState`, `renderScreenTree`, `stampCaptureMode`), deterministic
  grounding (the matcher, the gate `groundActionPlan`, row text, strict match,
  the stated-target check and the binding proposal), the pure compound helpers
  in `src/compound/` (the action metadata readers, fill re-read, desired state,
  the scroll loops, app-name resolution, the value mints, value assertions and
  saved-file comparison), `settle`, the abort and timeout helpers
  (`withAbort`), and secret templates and redaction (`SecretStore`,
  `SecretRedactor`, `RunSecretRedactor`, `basicAuthorizationValue`).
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
  `src/grounding/structure.ts`, and an element is identified by its place. A
  match whose only element has no ref is no match.
- The main entry also holds the control session. `createCtrlSession` builds a
  `CtrlSession` over one adapter, and `bindAdapter` builds an adapter with its
  one session, a `CtrlBoundAdapter`. A member config, the input of
  `buildMemberRunConfig`, the CLI's prepared suite and direct test, and the
  live editor hold that value and read the adapter off it; a field that needs
  the adapter alone, as a suite member binding's does for the live stream, is
  set from the value where it is built. The session observes with the settle
  a caller asks for, dispatches one action for a caller that hands in its
  state, and offers the bare screenshot, download-bytes and capture-support
  reads.
  Every result `dispatch` returns carries a status, who decided it and its
  verification; every observation carries an id from the session's counter.
  The session's `reportRefMiss` answers a ref miss its caller reports, naming
  the ref that missed. The loop reports one its gate found before dispatch,
  and one an Android or iOS adapter reported in its error text
  (`Unknown ref "…"`, `resolved to N elements`). Those adapters raise the first
  before any input; the second is taken to be raised before input too, which
  no test proves. The web adapter raises neither for an action that names a
  ref: it refuses with a typed block. Every binding block an adapter writes,
  and a reported ref miss, come back `refused` with a fresh observation and a
  proposal, or the reason there is none; nothing is sent a second time. The
  refusal reads `stale-ref` with its cause (a new document, a detached frame,
  an element that is gone or one that changed), or `ref-unresolved` for a ref
  the adapter's session never issued and for a reported ref miss. The stored
  block keeps the adapter's outcome, one of five values. Every verb has a
  route, and a verb only the loop answers, or `openApp` on web, is refused
  before any adapter call; so is an action whose verb the catalog lacks, as
  `unknown-verb`.
  The session never decides what to do next and never judges a step. Its files
  are in `src/session/`: `session.ts`, `dispatch.ts`, `observe.ts`, `status.ts`,
  `stale-binding.ts`, `verb-routes.ts` and `operation-evidence.ts`.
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
  (`makeScreenState`, `makeInterimNodes`), the screen conformance cases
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
