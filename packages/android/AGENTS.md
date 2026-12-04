# agent-qa package instructions: @vostride/agent-qa-android

## Scope

This package owns the Android Appium adapter, WebdriverIO session handling,
UiAutomator2 capabilities, and Android mobile action execution.
It also lists the Android phones, emulators and AVDs on this machine, and opens
sessions on remote Appium servers.

A fresh attempt (`startFreshAttempt`) is the adapter's own cleanup followed by
its own setup with the config it kept; it adds no reset of its own. The adapter
does not implement `undoMemberLeaks`.

## Read First

- `package.json`
- `src/adapter.ts`
- `src/session.ts`
- `src/devices-here.ts`
- `src/types.ts`
- `src/__tests__/adapter.test.ts`

## Commands

- Test: `pnpm --filter @vostride/agent-qa-android test`
- Typecheck: `pnpm --filter @vostride/agent-qa-android typecheck`
- Build: `pnpm --filter @vostride/agent-qa-android build`
