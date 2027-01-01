import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { fakeClaudeRunning } from './pantry.ts'

async function fakePs(script: string) {
  const bin = await mkdtempDisposable(join(tmpdir(), 'commands-'))
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await bin.remove()
  })
  await writeFile(join(bin.path, 'ps'), `#!/usr/bin/env node\n${script}`, { mode: 0o700 })
  vi.stubEnv('PATH', `${bin.path}:${process.env.PATH}`)
}

test('cleanup finds a leftover Claude anywhere in a process list over a megabyte long', async () => {
  await fakePs(`
    console.log('node /tmp/claude-first/claude')
    process.stdout.write('node other.js\\n'.repeat(100_000))
    process.stdout.write('node /tmp/claude-last/claude --print')
  `)
  expect(await fakeClaudeRunning('/tmp/claude-gone')).toBe(false)
  expect(await fakeClaudeRunning('/tmp/claude-first')).toBe(true)
  expect(await fakeClaudeRunning('/tmp/claude-last')).toBe(true)
})

test('a failed process listing cannot prove cleanup or expose commands', async () => {
  await fakePs(`
    console.log('node other.js')
    console.error('node other.js')
    process.exitCode = 1
  `)
  await expect(fakeClaudeRunning('/tmp/claude-gone')).rejects.toThrow(/^ps failed \(1\)$/)
})
