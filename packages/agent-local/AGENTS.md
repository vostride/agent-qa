# agent-qa package instructions: @vostride/agent-qa-agent-local

## Scope

This package is the storageImplementation home for local agent persistence. It
holds the local stores behind the neutral ports (`src/store/`: the sqlite job
store, the checkpoint store and the marks ledger beside each recorded run),
session logs and run analysis persistence, and the local composition root
(`src/composition/`) that assembles the run session and the function registry
every host shares. `src/composition/ctrl-session.ts` re-exports the control
session factory and `bindAdapter`, so a surface that may not import ctrl
builds its session, or an adapter bound with its one session, there.

The suite lifecycle's `restart` (`src/composition/run-composition.ts`) runs the
active suite's `endAttempt` hook and re-arms its setup for the next member. It
keeps the active key and the final teardown, so `finalize()` still releases the
suite when no later member arrives.

## Read First

- `package.json`
- `src/index.ts`
- `src/ownership-contract.ts`

## Commands

- Test: `pnpm --filter @vostride/agent-qa-agent-local test`
- Typecheck: `pnpm --filter @vostride/agent-qa-agent-local typecheck`
- Build: `pnpm --filter @vostride/agent-qa-agent-local build`
