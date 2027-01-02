import { writeSync } from 'node:fs'
import { Socket } from 'node:net'
import { pathToFileURL } from 'node:url'
import { load, uncaught } from '@vostride/protocol/extension'
import { handle, talk, type Peer } from '@vostride/protocol/talk'
import { explain, exported, place } from './explain.ts'
import { offers } from './offers.ts'
import { inTest } from './test.ts'
import { withoutVariables } from './variables.ts'

// The line of the extension can stand below many of a package.
Error.stackTraceLimit = 100
process.on('uncaughtException', error => {
  writeSync(2, uncaught + explain(error) + '\n')
  process.exit(1)
})
process.on('exit', () => {
  const line = place(new Error().stack)
  if (line) writeSync(2, `(${line})\n`)
})
process.stdin.on('close', () => process.exit())

// Runs in a closed container, one process for each extension.
const extension = offers()
const peer: Peer = talk({
  input: process.stdin, output: new Socket({ fd: 3, readable: false }), tell: explain,
  handlers: [
    handle(load, async given => {
      using _ = withoutVariables()
      // eslint-disable-next-line workspace/imports -- the file of an extension
      const { default: begin } = await import(pathToFileURL(process.argv[2]!).href)
      if (typeof begin !== 'function' || /^class\b/.test(String(begin))) {
        const at = exported()
        throw new Error('It exports no function. Write: export default function (vostride) { … }' + (at ? ` (${at})` : ''))
      }
      return await extension.load(begin, given)
    }),
    ...inTest(extension, (...args) => peer.call(...args), process.argv[3]),
  ],
})
