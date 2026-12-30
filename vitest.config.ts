import { join } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.test.ts', 'tests/**/*.test.ts'],
    globalSetup: 'tests/docker.ts',
    testTimeout: 60_000,
    // No test may reach the Claude of whoever runs it. One that needs an answer brings its own
    env: { PATH: join(import.meta.dirname, 'tests/claude/signed-out') + ':' + process.env.PATH },
    // Node itself loads the code, so an import that only Vite understands fails here too
    experimental: { viteModuleRunner: false },
  },
})
