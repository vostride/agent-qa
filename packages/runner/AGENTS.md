# agent-qa package instructions: @vostride/agent-qa-runner

## Scope

This package owns the step loop with the planner and the verifier, the run
layer, run result and trace DTOs, and the read-only `KnowledgeHintReader`
contract used by runner execution. It stays provider-neutral and
storage-neutral.

The loop holds a `CtrlSession` and a settle policy on its ports and has no
adapter port: it observes, screenshots and dispatches through the session it
is handed. The settle policy and its default are in `src/loop/settle-policy.ts`.
The member runner keeps the adapter for its own direct calls (navigate, the
`capture:` observe, the device-log poll, the log drains, the recording's start
and stop, and the disconnect flags). After a stale-binding result the loop
plans once on the observation the session returned, observes nothing itself
before that turn, and never sends an action a second time.

The `PlatformAdapter` port and the model-free modules live in
`@vostride/agent-qa-ctrl`, and the runner imports them from there. Its barrel
re-exports the names that moved, by name, as a temporary bridge: no new ctrl
name joins it, and it goes once no package imports a moved name through the
runner.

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
