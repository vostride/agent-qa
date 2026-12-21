# agent-qa package instructions: @vostride/agent-qa-safety

## Scope

This package is the browser-safe safety kernel. It owns three things:

- the provider-request prompt walker and the declared-secret masking middleware
  factory: `mapPromptLeaves`, `createMaskingMiddleware` and the
  `ProviderRequestParams` type;
- the neutral execution-context resolver seam: `getActiveExecutionContext`,
  `resolveExecutionContext`, `setActiveExecutionContextResolver`, and the
  `ExecutionContextResolver` and `ExecutionContextSignals` types;
- `src/serving/data-delimiters.ts` owns the frame. It builds
  `APP_OBSERVED_DATA_MEANING`, the sentence that explains the markers,
  from `APP_OBSERVED_DATA_OPEN` and `APP_OBSERVED_DATA_CLOSE`.
  `wrapAppObservedData` calls the exported `escapeAppObservedDataMarkers`
  to rewrite markers inside the text before enclosing it between the two
  marker lines. The frame expresses a posture. It asks the model to read
  application text as data and cannot enforce that instruction.
  A caller masks text before it frames it because rewriting a marker
  inside a declared value would keep the masking middleware that runs
  afterward from finding the value.

## Read First

- `package.json`
- `src/index.ts`
- `src/egress/masking-middleware.ts`
- `src/egress/map-prompt-leaves.ts`
- `src/policy/execution-context.ts`
- `src/serving/data-delimiters.ts`

## Commands

- Test: `pnpm --filter @vostride/agent-qa-safety test`
- Typecheck: `pnpm --filter @vostride/agent-qa-safety typecheck`
- Build: `pnpm --filter @vostride/agent-qa-safety build`
