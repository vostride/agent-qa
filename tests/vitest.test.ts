import { execFile } from 'node:child_process'
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, test } from 'vitest'

test.each([
  "test.only('pear', () => {})",
  "describe.only('fruit', () => { test('pear', () => {}) })",
])('rejects %s outside CI', async focused => {
  await using folder = await mkdtempDisposable(join(tmpdir(), 'fruit-'))
  await mkdir(join(folder.path, 'tests'))
  await writeFile(join(folder.path, 'tests/fruit.test.ts'), `
    ${focused}
    test('apple', () => expect('red').toBe('blue'))
  `)
  const run = promisify(execFile)('pnpm', ['vitest', 'run', '--dir', folder.path, '--globals', '--no-cache'], {
    env: { ...process.env, CI: undefined },
  })
  await expect(run).rejects.toMatchObject({ code: 1, stderr: expect.stringMatching(/\.only.*remove/i) })
})
