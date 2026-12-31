import { readFileSync } from 'node:fs'
import { findSourceMap, type SourceMapping } from 'node:module'
import { fileURLToPath } from 'node:url'
import { inspect } from 'node:util'

// The source map names the files of an extension as if they lay beside its program.
const folder = import.meta.dirname + '/'
const program = process.argv[2]!

// A line of the extension, such as `webhooks.ts:12` or `lib/rows.ts:3`. Nobody can change one of ours or of a package.
function shown(path: string, line: number | string) {
  const file = path.includes(folder) && path.slice(path.indexOf(folder) + folder.length)
  if (file && !/^(?:host|extension)\.mjs$|(?:^|\/)node_modules\//.test(file)) return `${file.replace(/^extensions\//, '')}:${line}`
}

// The line behind one of the program.
function origin(line: number, column = 0) {
  const { originalSource, originalLine } = findSourceMap(program)?.findEntry(line, column) as Partial<SourceMapping> ?? {}
  return originalSource && shown(fileURLToPath(originalSource), originalLine! + 1)
}

export function place(stack = '') {
  const lines = stack.split('\n')
  for (const line of lines) {
    const [, path, number] = /^ +at .*?(\/.+):(\d+):\d+\)?$/.exec(line) ?? []
    const found = path && shown(path, number!)
    if (found) return found
  }
  // If Node lacks a name that the program imports, nothing has run yet. The stack then begins with the line, and marks the name in it.
  const line = /^file:.+:(\d+)$/.exec(lines[0]!)?.[1]
  return line && origin(Number(line) - 1, lines[2]!.indexOf('^'))
}

// Where the extension defines what it exports, first of all the default.
export function exported() {
  const lines = readFileSync(program, 'utf8').split('\n')
  const all = lines.slice(lines.lastIndexOf('export {') + 1)
  const name = (all.find(line => line.includes(' as default')) ?? all[0]!).trim().split(/[ ,]/)[0]
  const line = lines.findIndex(line => /^(?:async )?(?:var|let|const|class|function\*?) ([^\s(={;]+)/.exec(line)?.[1] === name)
  return line < 0 ? undefined : origin(line)
}

function words(error: unknown): string {
  // eslint-disable-next-line unicorn/prefer-error-is-error -- The bundle has to run on Node 22, before Error.isError.
  if (!(error instanceof Error)) return typeof error === 'string' ? error : inspect(error)
  // A failed fetch has its reason in the cause, and a connection to several addresses in its errors.
  const cause = error.cause ?? (error as AggregateError).errors?.[0]
  const why = cause ? words(cause) : ''
  return (error.message.includes(why) ? error.message : [error.message, why].filter(Boolean).join(': ')) || error.name
}

// What went wrong in its own words, and the line of the extension that it comes from.
export function explain(error: unknown) {
  const at = place((error as Error | undefined)?.stack)
  return words(error) + (at ? ` (${at})` : '')
}
