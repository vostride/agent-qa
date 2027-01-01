import { join } from 'node:path'
import { defineConfig } from 'vitest/config'
import { BaseSequencer, type TestSpecification } from 'vitest/node'

// Without previous timings Vitest runs small files last. These two start several full verifications per test.
class LongSearchesFirst extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    // eslint-disable-next-line unicorn/no-array-sort -- Vitest's BaseSequencer.sort returns a new list of files.
    const ordered = await super.sort(files)
    const early = (file: TestSpecification) =>
      /\/search\/(repairs|visits)\.test\.ts$/.test(file.moduleId) && !this.ctx.cache.getTestSpecificationResult(file)
    return ordered.toSorted((a, b) => Number(early(b)) - Number(early(a)))
  }
}

export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.test.ts', 'tests/**/*.test.ts'],
    allowOnly: false,
    sequence: { sequencer: LongSearchesFirst },
    globalSetup: 'tests/docker.ts',
    // One test can play a whole check, which takes about a minute on a busy Docker host.
    testTimeout: 120_000,
    // No test may reach the Claude of whoever runs it. One that needs an answer brings its own
    env: { PATH: join(import.meta.dirname, 'tests/claude/signed-out') + ':' + process.env.PATH },
    // Node itself loads the code, so an import that only Vite understands fails here too
    experimental: { viteModuleRunner: false },
  },
})
