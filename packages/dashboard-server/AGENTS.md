# agent-qa package instructions: @vostride/agent-qa-dashboard

## Scope

This package owns the local dashboard server, SQLite database, routes, run queue,
dashboard reporter, test and suite file managers, live editor sessions, Appium
ownership, and dashboard-started MCP service lifecycle.

The database keeps every attempt of a retried test: a retry deletes no row, and
each attempt's steps, sub-actions, hook logs and result are stored under its
number. A version 2 file is upgraded to version 3 on open, in one transaction
(`UPGRADE_FROM_VERSION_2` in `src/db/schema.ts`), a new file is created at
version 3, and any other version is refused.

## Read First

- `package.json`
- `src/server/routes.ts`
- `src/server/server.ts`
- `src/db/database.ts`
- `src/execution/execution-backend.ts`
- `src/execution/in-process-backend.ts`
- `src/live-editor/session-manager.ts`
- `src/reporter/dashboard-subscriber.ts`
- `src/run-service/run-service-routes.ts`
- Relevant `src/__tests__/*.test.ts`

## Commands

- Test: `pnpm --filter @vostride/agent-qa-dashboard test`
- Typecheck: `pnpm --filter @vostride/agent-qa-dashboard typecheck`
- Build: `pnpm --filter @vostride/agent-qa-dashboard build`
