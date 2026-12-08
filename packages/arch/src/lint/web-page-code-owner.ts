// Code that runs in the page lives in packages/web/src/page, typed against the DOM: every
// Playwright page call in the web package's Node-side sources outside tests is handed a function
// a page module declares and exports, or a member read, which is how a run's own JavaScript
// arrives. A name passes only when it resolves, at the call, to a named import of a page module
// that exports that name as a function declaration or as a const initialised with an arrow
// function or a function expression; the page modules are read from the page folder's own
// sources. A function written in place, a string, a template, a name the file declares (one that
// shadows an import included) or imports from elsewhere, a page-module export of any other kind
// (a constant, a let, a class, an enum, a default, a re-export, an export list), a namespace
// import handed bare and any other expression are reported, and so is every page-folder import
// when no page module was read.
// A call is read whatever wraps its callee: parentheses, a type assertion or a non-null
// assertion. A spread at or before the code argument's position is reported, since it hides what
// the page is handed; one after it changes nothing. A page-call method read without calling it
// (through call, apply or bind, kept in a variable or handed on) is reported where it is read,
// since what the page is then handed cannot be seen. The rule knows the page-call methods by name
// and does not resolve a call's receiver, so a member of that name on any object counts. It does
// not see code that reaches the page by another door (a CDP command's parameters, addScriptTag, a
// page's content, a route's body), what a member read handed to a page call holds, a method taken
// by destructuring or by a computed member name, a bare function, whether a page-folder function
// holds everything it uses in its own body, or any source outside the web package's Node-side
// program, its scripts folder included. The parser is handed in: this package declares no
// external dependency, so its sources import no compiler.

import { join, posix, relative } from 'node:path'

const WEB_NODE_PROJECT = 'packages/web/tsconfig.json'
const WEB_PAGE_PROJECT = 'packages/web/src/page/tsconfig.json'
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

// `imported` is the export an import names: `default` for a default import, `*` for a namespace.
export type PageCode =
  | { kind: 'inline-function' }
  | { kind: 'string' }
  | { kind: 'template' }
  | { kind: 'name'; name: string; specifier?: string; imported?: string }
  | { kind: 'member-read' }
  | { kind: 'method-read' }
  | { kind: 'spread' }
  | { kind: 'other' }

export interface PageCall {
  file: string
  line: number
  method: string
  code: PageCode
}

export interface PageModule {
  file: string
  functions: string[]
}

export interface ParsedPageCalls {
  files: string[]
  calls: PageCall[]
  pageModules: PageModule[]
}

type PageCallParser = (
  nodeProject: string,
  pageProject: string,
  methods: Readonly<Record<string, number>>,
) => ParsedPageCalls

interface WebPageCodeScan {
  files: string[]
  calls: PageCall[]
  pageModules: PageModule[]
}

function isWebSource(file: string): boolean {
  return file.startsWith(WEB_SOURCES) && !file.split('/').includes('__tests__')
}

export function webPageCodeScan(repoRoot: string, parse: PageCallParser): WebPageCodeScan {
  const repoPath = (file: string): string => relative(repoRoot, file).replaceAll('\\', '/')
  const parsed = parse(
    join(repoRoot, WEB_NODE_PROJECT),
    join(repoRoot, WEB_PAGE_PROJECT),
    PAGE_CALL_CODE_ARGUMENT,
  )
  const files = parsed.files.map(repoPath).filter(isWebSource).sort()
  const calls = parsed.calls
    .map((call) => ({ ...call, file: repoPath(call.file) }))
    .filter((call) => isWebSource(call.file))
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
  const pageModules = parsed.pageModules
    .map((module) => ({ ...module, file: repoPath(module.file) }))
    .filter((module) => module.file.startsWith(PAGE_FOLDER) && isWebSource(module.file))
    .sort((a, b) => a.file.localeCompare(b.file))
  return { files, calls, pageModules }
}

function resolveSpecifier(file: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined
  const target = posix.normalize(posix.join(posix.dirname(file), specifier))
  return target.startsWith(PAGE_FOLDER) ? target : undefined
}

function withoutExtension(file: string): string {
  return file.replace(/\.[cm]?[jt]sx?$/, '')
}

function nameProblem(
  call: PageCall,
  code: Extract<PageCode, { kind: 'name' }>,
  pageModules: readonly PageModule[],
): string | undefined {
  const target =
    code.specifier === undefined ? undefined : resolveSpecifier(call.file, code.specifier)
  if (target === undefined) {
    return `${code.name}, which the file does not import from the page folder`
  }
  if (pageModules.length === 0) {
    return `${code.name}, which is imported from the page folder, where no page module was read`
  }
  const module = pageModules.find(
    (candidate) => withoutExtension(candidate.file) === withoutExtension(target),
  )
  if (module && code.imported !== undefined && module.functions.includes(code.imported)) {
    return undefined
  }
  const owner = module?.file ?? 'a page module'
  return `${code.name}, which is not a function that ${owner} declares and exports`
}

// What is wrong with a page call, or undefined when nothing is.
function offenceOf(call: PageCall, pageModules: readonly PageModule[]): string | undefined {
  const { code } = call
  const at = `${call.file}:${call.line}`
  const hands = (what: string): string => `${at} hands ${call.method}() ${what}`
  switch (code.kind) {
    case 'member-read':
      return undefined
    case 'method-read':
      return (
        `${at} reads ${call.method} without calling it,` +
        ' so what the page is handed cannot be seen'
      )
    case 'name': {
      const problem = nameProblem(call, code, pageModules)
      return problem === undefined ? undefined : hands(problem)
    }
    case 'inline-function':
      return hands('an inline function')
    case 'string':
      return hands('a string')
    case 'template':
      return hands('a template')
    case 'spread':
      return hands('a spread, which hides what the page is handed')
    case 'other':
      return hands('an expression that is neither')
  }
}

export function findWebPageCodeOffenders(scan: WebPageCodeScan): string[] {
  if (scan.calls.length === 0) {
    return [`${RULE}: no page call of packages/web/src was read, so the rule checked nothing`]
  }
  const offenders: string[] = []
  for (const call of scan.calls) {
    const offence = offenceOf(call, scan.pageModules)
    if (offence === undefined) continue
    offenders.push(
      `${RULE}: ${offence};` +
        ' code that runs in the page is a function imported from packages/web/src/page',
    )
  }
  return offenders
}
