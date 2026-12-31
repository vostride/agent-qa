import { writeSync } from 'node:fs'
import { Socket } from 'node:net'
import { pathToFileURL } from 'node:url'
import { load } from '@vostride/protocol/extension'
import { handle, talk } from '@vostride/protocol/talk'
import { offers } from './offers.ts'
import { inTest } from './test.ts'

// The message, and the line of the extension that it comes from.
function location(error: Error) {
  return /[\w.-]+\.ts:\d+/.exec(error.stack ?? '')?.[0]
}
function explain(error: unknown) {
  // eslint-disable-next-line unicorn/prefer-error-is-error -- The bundle has to run on Node 22, before Error.isError.
  if (!(error instanceof Error)) return String(error)
  const place = location(error)
  return error.message + (place ? ` (${place})` : '')
}
process.on('uncaughtException', error => {
  writeSync(2, explain(error) + '\n')
  process.exit(1)
})
process.on('exit', () => {
  const line = location(new Error())
  if (line) writeSync(2, `(${line})\n`)
})
process.stdin.on('close', () => process.exit())

// Runs in a closed container, one process for each extension.
const extension = offers()
talk({
  input: process.stdin, output: new Socket({ fd: 3, readable: false }), tell: explain,
  handlers: [
    handle(load, async () => {
      // eslint-disable-next-line workspace/imports -- the file of an extension
      const { default: begin } = await import(pathToFileURL(process.argv[2]!).href)
      if (typeof begin !== 'function') throw new Error('It exports no function. Write: export default function (vostride) { … }')
      await begin(extension.vostride)
      return extension.list()
    }),
    ...inTest(extension, process.argv[3]),
  ],
})
