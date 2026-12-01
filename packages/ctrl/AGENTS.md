# agent-qa package instructions: @vostride/agent-qa-ctrl

## Scope

This package is the model-free control core of agent-qa. It holds what the run
loop and the platform adapters share.

- It names no model package (`ai`, `@ai-sdk/*`, `@vostride/agent-qa-model`), in
  sources or tests, and never calls a model provider.
- The package has three entries: the main entry, `./adapter` and `./testing`.
- The main entry holds what the run loop and the adapters share: key
  conversion, the tool registry with the bare action schemas and the grounding
  error, the storage-state port, the screen builder (`buildScreenState`,
  `renderScreenTree`, `stampCaptureMode`) and deterministic grounding (the
  matcher, the gate `groundActionPlan`, row text, strict match and the
  stated-target check), and the pure compound helpers in `src/compound/` (the
  action metadata readers, fill re-read, desired state, the scroll loops,
  app-name resolution, the value mints, value assertions and saved-file
  comparison), `settle`, the abort and timeout helpers (`withAbort`), and
  secret templates and redaction (`SecretStore`, `SecretRedactor`,
  `RunSecretRedactor`, `basicAuthorizationValue`).
- The `./adapter` entry holds what a platform adapter needs: the
  `PlatformAdapter` port with its action, result, config and capability types,
  the console, network and accessibility entry types, remote leases, the remote
  session registry and refusal memory, the snapshot live stream, and the remote
  heartbeat.
- The `./testing` entry holds what tests share: the screen fixtures
  (`makeScreenState`, `makeInterimNodes`) and the screen conformance cases
  (`screenConformanceCases`).
- Import the `PlatformAdapter` port from `./adapter`. It is the only path that
  exports it; the main entry exports nothing from `adapter/` or `testing/`.

## Read First

- `package.json`
- `src/index.ts`
- `src/adapter/index.ts`
- `src/adapter/platform.ts`
- `src/testing/index.ts`
- `src/ownership-contract.ts`

## Commands

- Test: `pnpm --filter @vostride/agent-qa-ctrl test`
- Typecheck: `pnpm --filter @vostride/agent-qa-ctrl typecheck`
- Build: `pnpm --filter @vostride/agent-qa-ctrl build`
