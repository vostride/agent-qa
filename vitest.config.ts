import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.test.ts', 'tests/**/*.test.ts'],
    globalSetup: 'tests/docker.ts',
    testTimeout: 60_000,
    // Node itself loads the code, so an import that only Vite understands fails here too
    experimental: { viteModuleRunner: false },
  },
})
