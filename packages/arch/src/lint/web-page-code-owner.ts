// Code that runs in the page lives in packages/web/src/page, typed against the DOM: every
// Playwright page call in the web package's Node-side sources outside tests is handed a function
// imported from there, or a member read, which is how a run's own JavaScript arrives. A function
// written in place, a string, a template, a name the file declares or imports from elsewhere and
// any other expression are reported. The rule knows the page-call methods by name and does not
// resolve a call's receiver, so a member of that name on any object counts. It does not see code
// that reaches the page by another door (a CDP command's parameters, addScriptTag, a page's
// content, a route's body), what a member read holds, a call made through an alias of the method,
// a computed member name or a bare function, whether a page-folder function holds everything it
// uses in its own body, or any source outside the web package's Node-side program, its scripts
// folder included. The parser is handed in: this package declares no external dependency, so its
// sources import no compiler.

import { join, posix, relative } from 'node:path'

const WEB_NODE_PROJECT = 'packages/web/tsconfig.json'
const WEB_SOURCES = 'packages/web/src/'
const PAGE_FOLDER = 'packages/web/src/page/'

// The position of the argument that carries the page's code, by method name.
const PAGE_CALL_CODE_ARGUMENT: Readonly<Record<string, number>> = {
  evaluate: 0,
  evaluateHandle: 0,
  evaluateAll: 0,
  waitForFunction: 0,
  addInitScript: 0,
  $eval: 1,
  $$eval: 1,
}

const RULE = 'web-page-code-owner'

export type PageCode =
  | { kind: 'inline-function' }
  | { kind: 'string' }
  | { kind: 'template' }
  | { kind: 'name'; name: string; specifier?: string }
  | { kind: 'member-read' }
  | { kind: 'other' }

export interface PageCall {
  file: string
  line: number
  method: string
  code: PageCode
}

export interface ParsedPageCalls {
  files: string[]
  calls: PageCall[]
}

type PageCallParser = (
  tsconfigPath: string,
  methods: Readonly<Record<string, number>>,
) => ParsedPageCalls

interface WebPageCodeScan {
  files: string[]
  calls: PageCall[]
}

function isWebSource(file: string): boolean {
  return file.startsWith(WEB_SOURCES) && !file.split('/').includes('__tests__')
}

export function webPageCodeScan(repoRoot: string, parse: PageCallParser): WebPageCodeScan {
  const repoPath = (file: string): string => relative(repoRoot, file).replaceAll('\\', '/')
  const parsed = parse(join(repoRoot, WEB_NODE_PROJECT), PAGE_CALL_CODE_ARGUMENT)
  const files = parsed.files.map(repoPath).filter(isWebSource).sort()
  const calls = parsed.calls
    .map((call) => ({ ...call, file: repoPath(call.file) }))
    .filter((call) => isWebSource(call.file))
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
  return { files, calls }
}

function fromPageFolder(file: string, specifier: string): boolean {
  if (!specifier.startsWith('.')) return false
  return posix.normalize(posix.join(posix.dirname(file), specifier)).startsWith(PAGE_FOLDER)
}

function handedWhat(call: PageCall): string | undefined {
  const { code } = call
  switch (code.kind) {
    case 'member-read':
      return undefined
    case 'name':
      if (code.specifier !== undefined && fromPageFolder(call.file, code.specifier)) {
        return undefined
      }
      return `${code.name}, which the file does not import from the page folder`
    case 'inline-function':
      return 'an inline function'
    case 'string':
      return 'a string'
    case 'template':
      return 'a template'
    case 'other':
      return 'an expression that is neither'
  }
}

export function findWebPageCodeOffenders(scan: WebPageCodeScan): string[] {
  if (scan.calls.length === 0) {
    return [`${RULE}: no page call of packages/web/src was read, so the rule checked nothing`]
  }
  const offenders: string[] = []
  for (const call of scan.calls) {
    const what = handedWhat(call)
    if (what === undefined) continue
    offenders.push(
      `${RULE}: ${call.file}:${call.line} hands ${call.method}() ${what};` +
        ' code that runs in the page is a function imported from packages/web/src/page',
    )
  }
  return offenders
}
