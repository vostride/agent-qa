# agent-qa package instructions: @vostride/agent-qa-web

## Scope

This package owns browser automation through Playwright, page observation (ARIA
snapshot, element enrichment and scroll capture), action validation, smart
waits, scrolling helpers, screenshots, and accessibility checks. It launches a
browser here or connects to a remote one (a Playwright server or a CDP
endpoint).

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
- `src/element-resolver.ts`
- `src/observation.ts`
- `src/accessibility.ts`
- Relevant `src/__tests__/*.test.ts`

## Commands

- Test: `pnpm --filter @vostride/agent-qa-web test`
- Typecheck: `pnpm --filter @vostride/agent-qa-web typecheck`
- Build: `pnpm --filter @vostride/agent-qa-web build`
