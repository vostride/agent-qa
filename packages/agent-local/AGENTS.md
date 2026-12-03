# agent-qa package instructions: @vostride/agent-qa-agent-local

## Scope

This package is the storageImplementation home for local agent persistence. It
holds the local stores behind the neutral ports (`src/store/`: the sqlite job
store, the checkpoint store and the marks ledger beside each recorded run),
session logs and run analysis persistence, and the local composition root
(`src/composition/`) that assembles the run session and the function registry
every host shares. `src/composition/ctrl-session.ts` re-exports the control
session factory, so a surface that may not import ctrl builds its session
there.

## Read First

- `package.json`
- `src/index.ts`
- `src/ownership-contract.ts`

## Commands

- Test: `pnpm --filter @vostride/agent-qa-agent-local test`
- Typecheck: `pnpm --filter @vostride/agent-qa-agent-local typecheck`
- Build: `pnpm --filter @vostride/agent-qa-agent-local build`
