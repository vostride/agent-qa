# agent-qa package instructions: @vostride/agent-qa-ctrl

## Scope

This package is the model-free control core of agent-qa. It holds what the run
loop and the platform adapters share.

- It names no model package (`ai`, `@ai-sdk/*`, `@vostride/agent-qa-model`), in
  sources or tests, and never calls a model provider.
- The main entry holds the shared helpers, such as key conversion:
  `convertKeysForPlatform` and `isMacPlatform`.
- The `./adapter` entry holds what a platform adapter needs: the remote
  heartbeat, `createRemoteHeartbeat` and its types and bounds.

## Read First

- `package.json`
- `src/index.ts`
- `src/adapter/index.ts`
- `src/ownership-contract.ts`

## Commands

- Test: `pnpm --filter @vostride/agent-qa-ctrl test`
- Typecheck: `pnpm --filter @vostride/agent-qa-ctrl typecheck`
- Build: `pnpm --filter @vostride/agent-qa-ctrl build`
