import { ESLint } from 'eslint'
import { expect, test } from 'vitest'

const eslint = new ESLint()

async function lint(filePath: string, code: string) {
  const [result] = await eslint.lintText(code, { filePath })
  return result!.messages.map(({ message }) => message)
}

test.each([
  ['runner/src/read.ts', 'enum Color { Blue }', 'enum'],
  ['runner/src/read.ts', "import './notes.js'", '.ts'],
  ['runner/src/read.ts', "export * from './notes'", '.ts'],
  ['runner/src/read.ts', "import type { Note } from './notes.js'", '.ts'],
  ['runner/src/read.ts', "await import('./notes.js')", '.ts'],
  ['runner/src/read.ts', "await import('./notes.json')", "type: 'json'"],
  ['runner/src/read.ts', "await import('./notes.json', { with: { type: 'text' } })", "type: 'json'"],
  ['runner/src/read.mjs', "import './notes.json'", "type: 'json'"],
  ['runner/src/read.ts', "export { default } from './notes.json'", "type: 'json'"],
  ['runner/src/read.ts', "import '@vostride/protocol/base.ts'", 'extension'],
  ['runner/src/rooms/read.ts', "export * from '../../../protocol/src/base.ts'", '@vostride/'],
  ['runner/src/read.test.ts', "await import('../../worker/src/main.ts')", '@vostride/'],
  ['runner/src/read.ts', "import '../../../tests/docker.ts'", '@vostride/'],
  ['runner/src/read.mjs', "import '@vostride/worker/main'", 'child'],
  ['runner/src/read.ts', "await import('@vostride/session/main')", 'child'],
  ['engine/src/read.ts', "import '@modelcontextprotocol/server'", 'engine'],
  ['engine/src/read.ts', "import '@modelcontextprotocol/client'", 'engine'],
  ['runner/extensions/read.ts', "import '@modelcontextprotocol/client'", 'extension'],
  ['runner/src/extensions/host/read.ts', "import '@modelcontextprotocol/client'", 'runner'],
  ['worker/src/read.ts', "import '@modelcontextprotocol/client'", 'worker'],
  ['engine/src/read.test.ts', "await import(`@vostride/session/model/ask`)", 'engine'],
  ['worker/src/read.ts', "export type { Tool } from '@vostride/session/model/tools'", 'worker'],
  ['worker/src/read.ts', "await import('@anthropic-ai/sdk')", 'worker'],
  ['worker/src/read.ts', 'await import(name)', 'literal'],
  ['worker/src/read.ts', "import 'playwright-core'", 'worker'],
  ['worker/src/read.test.ts', "console.log('ready')", 'console'],
  ['worker/src/read.ts', "process.stdout.write('ready')", 'stdout'],
  ['worker/src/read.ts', "const { stdout } = process; stdout.write('ready')", 'stdout'],
  ['worker/src/read.ts', "const output = process.stdout; output.end('ready')", 'stdout'],
  ['session/src/read.ts', "globalThis.console.error('ready')", 'console'],
  ['session/src/read.ts', "import 'node:console'", 'console'],
  ['session/src/read.ts', "import { stdout as out } from 'node:process'; out.write('ready')", 'stdout'],
  ['session/src/read.ts', "import process from 'node:process'; process.stdout.write('ready')", 'stdout'],
  ['engine/src/read.ts', "console.log('ready')", 'stdout'],
  ['engine/src/read.ts', "import 'node:console'", 'stdout'],
  ['engine/src/read.ts', "process.stdout.end('ready')", 'stdout'],
  ['engine/src/read.ts', "const { stdout: out } = process; out.write('ready')", 'stdout'],
  ['protocol/src/talk.ts', "console.log('ready')", 'console'],
  ['protocol/src/talk.ts', "globalThis.console.info('ready')", 'stdout'],
  ['protocol/src/talk.ts', "process.stdout.write('ready')", 'stdout'],
  ['protocol/src/talk.ts', 'globalThis.Temporal.Now.instant()', 'clock'],
  ['answers/src/read.ts', "import { readFile } from 'node:fs/promises'", 'answers'],
  ['answers/src/read.ts', "await import(('node:http'))", 'answers'],
  ['answers/src/read.ts', "await fetch('/notes')", 'fetch'],
  ['answers/src/read.ts', "import '@vostride/protocol/talk'", 'protocol data'],
  ['answers/src/read.ts', 'new Date()', 'clock'],
  ['answers/src/read.ts', 'Temporal.Now.instant()', 'clock'],
  ['answers/src/read.ts', 'globalThis.Temporal.Now.instant()', 'clock'],
  ['answers/src/read.ts', 'AbortSignal.timeout(100)', 'clock'],
  ['answers/src/read.test.ts', 'performance.now()', 'clock'],
  ['runner/src/read.ts', 'Date.now()', 'clock'],
  ['runner/src/read.ts', 'process.hrtime.bigint()', 'clock'],
  ['runner/src/read.ts', "import { uptime } from 'node:process'", 'clock'],
  ['runner/src/read.ts', "import 'node:perf_hooks'", 'clock'],
  ['worker/src/read.ts', 'Date.now()', 'clock'],
  ['session/src/read.ts', 'globalThis.Temporal.Now.instant()', 'clock'],
  ['engine/src/page/read.ts', 'Date.now()', 'clock'],
  ['protocol/src/read.ts', "import 'node:stream'", 'protocol'],
  ['protocol/src/read.ts', "import './talk.ts'", 'protocol data'],
  ['protocol/src/talk.ts', "import 'node:fs'", 'protocol'],
  ['protocol/src/read.ts', 'process.env', 'process'],
  ['protocol/src/read.ts', "globalThis.fetch('/notes')", 'fetch'],
  ['engine/src/read.ts', 'document.title', 'document'],
  ['engine/src/read.ts', 'getComputedStyle(button)', 'getComputedStyle'],
  ['engine/src/page/read.test.ts', 'document.title', 'document'],
  ['runner/src/read.test.ts', 'globalThis.document.title', 'document'],
  ['engine/src/page/read.ts', 'process.pid', 'process'],
  ['engine/src/page/read.ts', "import 'node:fs'", 'browser'],
])('%s rejects %s', async (file, code, reason) => {
  expect(await lint(`packages/${file}`, code)).toContainEqual(expect.stringContaining(reason))
})

test.each([
  ['runner/src/rooms/read.ts', "export { startClock } from '../clock.ts'"],
  ['runner/src/clock.ts', 'performance.now()'],
  ['runner/src/read.ts', "import.meta.resolve('@vostride/worker/main')"],
  ['runner/src/read.ts', "import.meta.resolve('@vostride/session/main')"],
  ['runner/src/read.ts', "await import('@vostride/answers/startup')"],
  ['runner/src/connections/client.ts', "import '@modelcontextprotocol/client'"],
  ['answers/src/read.ts', "import type { Answer } from '@vostride/protocol/base'"],
  ['answers/src/read.test.ts', "import { expect } from 'vitest'"],
  ['answers/src/read.ts', 'Temporal.Instant.fromEpochMilliseconds(0)'],
  ['protocol/src/read.ts', "import { z } from 'zod'"],
  ['protocol/src/talk.ts', "import { Readable } from 'node:stream'"],
  ['protocol/src/talk.ts', "console.error('No answer')"],
  ['protocol/src/talk.test.ts', "import { spawn } from 'node:child_process'"],
  ['engine/src/read.ts', "import 'playwright-core'"],
  ['engine/src/page/read.ts', 'document.title'],
  ['engine/src/page/read.ts', "console.log('ready')"],
  ['worker/src/read.ts', "await import('@vostride/engine/context')"],
  ['worker/src/read.ts', "import { parse } from 'csv-parse/sync'"],
  ['worker/src/read.ts', 'const output = process.stdout'],
  ['worker/src/read.ts', "const { stdout, stderr } = process; stderr.write('retry'); const pipes = { output: stdout }"],
  ['worker/src/read.ts', "const { stdout } = process; function save(stdout) { stdout.write('ready') }"],
  ['worker/src/read.ts', "function save(process) { const { stdout } = process; stdout.write('ready') }"],
  ['session/src/read.ts', "import '@modelcontextprotocol/server'"],
  ['session/src/read.test.ts', "import '@modelcontextprotocol/client'"],
  ['session/src/read.test.ts', "import '../../../tests/docker.ts'"],
  ['protocol/src/read.test.ts', "import notes from './notes.json' with { type: 'json' }"],
  ['protocol/src/read.test.ts', "import type Notes from './notes.json'"],
  ['runner/src/read.ts', "await import('./notes.json', { with: { type: 'json' } })"],
  ['session/src/read.ts', "const console = { log() {} }; console.log()"],
])('%s allows %s', async (file, code) => {
  expect(await lint(`packages/${file}`, code)).toEqual([])
})

test.each(['runs/7/builds/old/app.ts', 'packages/engine/dist/page.js', 'node_modules/a/index.ts', 'coverage/report.js'])(
  'skips %s', async (file) => {
    expect(await eslint.isPathIgnored(file)).toBe(true)
  },
)
