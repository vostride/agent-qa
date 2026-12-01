# agent-qa package instructions: @vostride/agent-qa-runner

## Scope

This package owns the step loop and the run layer, run result and trace DTOs,
and the read-only `KnowledgeHintReader` contract used by runner execution. It
stays provider-neutral and storage-neutral.

The `PlatformAdapter` port and the model-free modules live in
`@vostride/agent-qa-ctrl`. The runner's re-exports of names that moved there
are temporary and go once no package imports them through the runner.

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
