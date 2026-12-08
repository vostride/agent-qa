import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { findWebPageCodeOffenders, webPageCodeScan } from '../web-page-code-owner.js'
import { parsePageCalls } from './typescript-parser.js'

const testDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(testDir, '..', '..', '..', '..', '..')

const NODE_FILE = 'packages/web/src/reader.ts'
const TEST_FILE = 'packages/web/src/__tests__/reader.test.ts'

const NODE_TSCONFIG = JSON.stringify({
  compilerOptions: { target: 'ES2022', module: 'NodeNext', strict: true, noEmit: true },
  include: ['src'],
  exclude: ['src/page'],
})

const PAGE_TSCONFIG_FILE = 'packages/web/src/page/tsconfig.json'
const PAGE_TSCONFIG = JSON.stringify({
  compilerOptions: {
    target: 'ES2022',
    module: 'NodeNext',
    strict: true,
    noEmit: true,
    lib: ['ES2022', 'DOM'],
  },
  include: ['.'],
})

function source(lines: string[]): string {
  return [...lines, ''].join('\n')
}

function offender(file: string, line: number, method: string, what: string): string {
  return (
    `web-page-code-owner: ${file}:${line} hands ${method}() ${what};` +
    ' code that runs in the page is a function imported from packages/web/src/page'
  )
}

function methodRead(file: string, line: number, method: string): string {
  return (
    `web-page-code-owner: ${file}:${line} reads ${method} without calling it, so what the page` +
    ' is handed cannot be seen; code that runs in the page is a function imported from' +
    ' packages/web/src/page'
  )
}

function notImported(name: string): string {
  return `${name}, which the file does not import from the page folder`
}

function notAFunction(name: string, module: string): string {
  return `${name}, which is not a function that ${module} declares and exports`
}

function noPageModule(name: string): string {
  return `${name}, which is imported from the page folder, where no page module was read`
}

const HIDDEN_BY_SPREAD = 'a spread, which hides what the page is handed'

const CHECKED_NOTHING =
  'web-page-code-owner: no page call of packages/web/src was read, so the rule checked nothing'

const roots: string[] = []

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'agent-qa-arch-web-page-code-owner-'))
  roots.push(root)
  return root
}

afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function webProject(files: Record<string, string>): string {
  const root = tempRoot()
  const all = {
    'packages/web/tsconfig.json': NODE_TSCONFIG,
    [PAGE_TSCONFIG_FILE]: PAGE_TSCONFIG,
    'packages/web/src/page/title.ts': 'export function readTitle() {\n  return 1\n}\n',
    ...files,
  }
  for (const [file, text] of Object.entries(all)) {
    const absFile = join(root, file)
    mkdirSync(dirname(absFile), { recursive: true })
    writeFileSync(absFile, text)
  }
  return root
}

function offendersOf(root: string): string[] {
  return findWebPageCodeOffenders(webPageCodeScan(root, parsePageCalls))
}

describe('a page call of the web package is handed a function from the page folder', () => {
  it('reports an inline function, a string, a template, a name the file declares and a name imported from outside the page folder, each with its file, line and method', () => {
    const root = webProject({
      [NODE_FILE]: source([
        "import { formatTitle } from './page-format.js'",
        "const SCRIPT = 'document.title'",
        'function countLinks() {',
        '  return 1',
        '}',
        'export async function read(page, context, key) {',
        '  await page.evaluate(() => document.title)',
        '  await page.evaluate(function () {',
        '    return document.title',
        '  })',
        "  await page.evaluate('document.title')",
        '  await page.evaluate(`document.${key}`)',
        '  await page.evaluate(SCRIPT)',
        '  await page.evaluate(countLinks)',
        '  await context.addInitScript(formatTitle)',
        '}',
      ]),
    })

    expect(offendersOf(root)).toEqual([
      offender(NODE_FILE, 7, 'evaluate', 'an inline function'),
      offender(NODE_FILE, 8, 'evaluate', 'an inline function'),
      offender(NODE_FILE, 11, 'evaluate', 'a string'),
      offender(NODE_FILE, 12, 'evaluate', 'a template'),
      offender(NODE_FILE, 13, 'evaluate', notImported('SCRIPT')),
      offender(NODE_FILE, 14, 'evaluate', notImported('countLinks')),
      offender(NODE_FILE, 15, 'addInitScript', notImported('formatTitle')),
    ])
  })

  it('does not report a page-folder function, bare or wrapped in parentheses or an assertion, or a member read', () => {
    const root = webProject({
      [NODE_FILE]: source([
        "import { readTitle } from './page/title.js'",
        'export async function read(page, action) {',
        '  await page.evaluate(readTitle)',
        '  await page.evaluate(action.expr)',
        "  await page.evaluate(action['expr'])",
        '  await page.evaluate((readTitle))',
        '  await page.evaluate(readTitle as never)',
        '  await page.evaluate(<never>readTitle)',
        '  await page.evaluate(readTitle satisfies unknown)',
        '  await page.evaluate(readTitle!)',
        '}',
      ]),
      'packages/web/src/sub/nested.ts': source([
        "import * as titles from '../page/title.js'",
        'export const read = (page) => page.evaluate(titles.readTitle)',
      ]),
    })

    expect(offendersOf(root)).toEqual([])
  })

  it('does not report a function a page module declares and exports, under its own name or renamed with as, or a const initialised with an arrow function or a function expression', () => {
    const root = webProject({
      'packages/web/src/page/readers.ts': source([
        'export const readArrow = () => 1',
        'export const readExpression = function () {',
        '  return 1',
        '}',
      ]),
      [NODE_FILE]: source([
        "import { readTitle, readTitle as titleOf } from './page/title.js'",
        "import { readArrow, readExpression as expressionOf } from './page/readers.js'",
        'export async function read(page) {',
        '  await page.evaluate(readTitle)',
        '  await page.evaluate(titleOf)',
        '  await page.evaluate(readArrow)',
        '  await page.evaluate(expressionOf)',
        '}',
      ]),
    })

    expect(offendersOf(root)).toEqual([])
  })

  it('reports a name that shadows a page-folder import: a const, a parameter, a destructured binding and a function declared later in the same body, and not the import outside them', () => {
    const root = webProject({
      [NODE_FILE]: source([
        "import { readTitle } from './page/title.js'",
        'export async function constant(page) {',
        '  const readTitle = () => document.cookie',
        '  return page.evaluate(readTitle)',
        '}',
        'export async function parameter(page, readTitle) {',
        '  return page.evaluate(readTitle)',
        '}',
        'export async function destructured(page, { readTitle }) {',
        '  return page.evaluate(readTitle)',
        '}',
        'export async function hoisted(page) {',
        '  await page.evaluate(readTitle)',
        '  function readTitle() {',
        '    return document.cookie',
        '  }',
        '}',
        'export const outside = (page) => page.evaluate(readTitle)',
      ]),
    })

    expect(offendersOf(root)).toEqual([
      offender(NODE_FILE, 4, 'evaluate', notImported('readTitle')),
      offender(NODE_FILE, 7, 'evaluate', notImported('readTitle')),
      offender(NODE_FILE, 10, 'evaluate', notImported('readTitle')),
      offender(NODE_FILE, 13, 'evaluate', notImported('readTitle')),
    ])
  })

  it('reports a page-folder import that is not a function the page module declares and exports: a string, a template, a let, a class, an enum, a default, a re-export and a namespace handed bare', () => {
    const codes = 'packages/web/src/page/codes.ts'
    const title = 'packages/web/src/page/title.ts'
    const root = webProject({
      [codes]: source([
        "export const TITLE_CODE = 'document.title'",
        "export const TEMPLATE_CODE = `document.${'title'}`",
        'export let readLater = () => 1',
        'export class Reader {}',
        'export enum Kind {',
        '  Title,',
        '}',
        'export default function readDefault() {',
        '  return 1',
        '}',
        "export { readTitle as readAgain } from './title.js'",
      ]),
      [NODE_FILE]: source([
        'import readDefault, {',
        '  Kind,',
        '  Reader,',
        '  TEMPLATE_CODE,',
        '  TITLE_CODE,',
        '  readAgain,',
        '  readLater,',
        "} from './page/codes.js'",
        "import * as titles from './page/title.js'",
        'export async function read(page) {',
        '  await page.evaluate(TITLE_CODE)',
        '  await page.evaluate(TEMPLATE_CODE)',
        '  await page.evaluate(readLater)',
        '  await page.evaluate(Reader)',
        '  await page.evaluate(Kind)',
        '  await page.evaluate(readDefault)',
        '  await page.evaluate(readAgain)',
        '  await page.evaluate(titles)',
        '}',
      ]),
    })

    expect(offendersOf(root)).toEqual([
      offender(NODE_FILE, 11, 'evaluate', notAFunction('TITLE_CODE', codes)),
      offender(NODE_FILE, 12, 'evaluate', notAFunction('TEMPLATE_CODE', codes)),
      offender(NODE_FILE, 13, 'evaluate', notAFunction('readLater', codes)),
      offender(NODE_FILE, 14, 'evaluate', notAFunction('Reader', codes)),
      offender(NODE_FILE, 15, 'evaluate', notAFunction('Kind', codes)),
      offender(NODE_FILE, 16, 'evaluate', notAFunction('readDefault', codes)),
      offender(NODE_FILE, 17, 'evaluate', notAFunction('readAgain', codes)),
      offender(NODE_FILE, 18, 'evaluate', notAFunction('titles', title)),
    ])
  })

  it('reports a page-folder import when no page module was read', () => {
    const root = webProject({
      [NODE_FILE]: source([
        "import { readTitle } from './page/title.js'",
        'export const read = (page) => page.evaluate(readTitle)',
      ]),
    })
    rmSync(join(root, PAGE_TSCONFIG_FILE))

    expect(offendersOf(root)).toEqual([
      offender(NODE_FILE, 2, 'evaluate', noPageModule('readTitle')),
    ])
  })

  it('reads the five first-argument methods at their first argument and the two selector methods at their second', () => {
    const root = webProject({
      [NODE_FILE]: source([
        "import { readTitle } from './page/title.js'",
        'export async function read(page, locator, context) {',
        "  await page.evaluate('1', readTitle)",
        "  await page.evaluateHandle('1')",
        "  await locator.evaluateAll('1')",
        "  await page.waitForFunction('1')",
        "  await context.addInitScript('1')",
        "  await page.$eval('#a', '1')",
        "  await page.$$eval('#a', '1')",
        "  await page.$eval('#a', readTitle)",
        "  await page.waitForFunction(readTitle, '1')",
        '}',
      ]),
    })

    expect(offendersOf(root)).toEqual([
      offender(NODE_FILE, 3, 'evaluate', 'a string'),
      offender(NODE_FILE, 4, 'evaluateHandle', 'a string'),
      offender(NODE_FILE, 5, 'evaluateAll', 'a string'),
      offender(NODE_FILE, 6, 'waitForFunction', 'a string'),
      offender(NODE_FILE, 7, 'addInitScript', 'a string'),
      offender(NODE_FILE, 8, '$eval', 'a string'),
      offender(NODE_FILE, 9, '$$eval', 'a string'),
    ])
  })

  it('reports a page call whose callee is wrapped in a non-null assertion, a type assertion or parentheses, handed an inline function', () => {
    const root = webProject({
      [NODE_FILE]: source([
        'type Page = { evaluate(code: unknown): Promise<unknown> }',
        'export async function read(page: Page) {',
        '  await page.evaluate!(() => document.title)',
        "  await (page.evaluate as Page['evaluate'])(() => document.title)",
        '  await (page.evaluate)(() => document.title)',
        '}',
      ]),
    })

    expect(offendersOf(root)).toEqual([
      offender(NODE_FILE, 3, 'evaluate', 'an inline function'),
      offender(NODE_FILE, 4, 'evaluate', 'an inline function'),
      offender(NODE_FILE, 5, 'evaluate', 'an inline function'),
    ])
  })

  it('reads a page call through a wrapped callee and does not report a function a page module declares and exports', () => {
    const root = webProject({
      [NODE_FILE]: source([
        "import { readTitle } from './page/title.js'",
        'type Page = { evaluate(code: unknown): Promise<unknown> }',
        'export async function read(page: Page) {',
        '  await page.evaluate!(readTitle)',
        "  await (page.evaluate as Page['evaluate'])(readTitle)",
        '  await (page.evaluate)(readTitle)',
        '}',
      ]),
    })
    const scan = webPageCodeScan(root, parsePageCalls)
    const read = scan.calls.map(({ line, method, code }) => ({ line, method, kind: code.kind }))

    expect(read).toEqual([
      { line: 4, method: 'evaluate', kind: 'name' },
      { line: 5, method: 'evaluate', kind: 'name' },
      { line: 6, method: 'evaluate', kind: 'name' },
    ])
    expect(findWebPageCodeOffenders(scan)).toEqual([])
  })

  it('reports a page-call method read without calling it, through call, apply or bind or kept in a variable, whatever it is later handed', () => {
    const root = webProject({
      [NODE_FILE]: source([
        "import { readTitle } from './page/title.js'",
        'export async function read(page) {',
        '  await page.evaluate.call(page, () => document.title)',
        '  await page.evaluate.apply(page, [() => document.title])',
        '  await page.evaluate.bind(page)(() => document.title)',
        '  const evaluate = page.evaluate',
        '  await evaluate(() => document.title)',
        '  await page.evaluate.call(page, readTitle)',
        "  await (page.$eval as never).call(page, '#a', readTitle)",
        '  const title = page.title',
        '  await page.content.call(page)',
        '  await page.evaluate(readTitle)',
        '}',
      ]),
      [TEST_FILE]: source(['export const run = (page) => page.evaluate.call(page, () => 1)']),
    })

    expect(offendersOf(root)).toEqual([
      methodRead(NODE_FILE, 3, 'evaluate'),
      methodRead(NODE_FILE, 4, 'evaluate'),
      methodRead(NODE_FILE, 5, 'evaluate'),
      methodRead(NODE_FILE, 6, 'evaluate'),
      methodRead(NODE_FILE, 8, 'evaluate'),
      methodRead(NODE_FILE, 9, '$eval'),
    ])
  })

  it('reports a page call whose code argument is hidden by a spread at or before its position, and reads one whose spread comes after it', () => {
    const root = webProject({
      [NODE_FILE]: source([
        "import { readTitle } from './page/title.js'",
        'declare const args: [string, () => number]',
        'declare const rest: unknown[]',
        'export async function read(page) {',
        '  await page.$eval(...args)',
        "  await page.$$eval(...(['a', () => 1] as const))",
        '  await page.evaluate(...([() => 1] as const))',
        "  await page.$eval('a', ...rest)",
        '  await page.evaluate(readTitle, ...rest)',
        "  await page.$eval('a', readTitle, ...rest)",
        '}',
      ]),
    })
    const scan = webPageCodeScan(root, parsePageCalls)
    const read = scan.calls.map(({ file, line, method, code }) => ({
      file,
      line,
      method,
      kind: code.kind,
    }))

    expect(read.filter(({ kind }) => kind === 'name')).toEqual([
      { file: NODE_FILE, line: 9, method: 'evaluate', kind: 'name' },
      { file: NODE_FILE, line: 10, method: '$eval', kind: 'name' },
    ])
    expect(findWebPageCodeOffenders(scan)).toEqual([
      offender(NODE_FILE, 5, '$eval', HIDDEN_BY_SPREAD),
      offender(NODE_FILE, 6, '$$eval', HIDDEN_BY_SPREAD),
      offender(NODE_FILE, 7, 'evaluate', HIDDEN_BY_SPREAD),
      offender(NODE_FILE, 8, '$eval', HIDDEN_BY_SPREAD),
    ])
  })

  it("reads an optional call, a call on a call's result and a call with a type argument as before", () => {
    const root = webProject({
      [NODE_FILE]: source([
        'export async function read(page, maybe) {',
        '  await maybe?.evaluate(() => document.title)',
        '  await page.evaluate?.(() => document.title)',
        '  await page.mainFrame().evaluate(() => document.title)',
        '  await page.evaluate<string>(() => document.title)',
        '}',
      ]),
    })

    expect(offendersOf(root)).toEqual([
      offender(NODE_FILE, 2, 'evaluate', 'an inline function'),
      offender(NODE_FILE, 3, 'evaluate', 'an inline function'),
      offender(NODE_FILE, 4, 'evaluate', 'an inline function'),
      offender(NODE_FILE, 5, 'evaluate', 'an inline function'),
    ])
  })

  it('does not read a method of another name, a method name in a comment or a string, a bare function, or a call with no code argument', () => {
    const root = webProject({
      [NODE_FILE]: source([
        "import { readTitle } from './page/title.js'",
        '// page.evaluate(() => document.title)',
        'export async function read(page, worker, evaluate) {',
        "  const text = 'page.evaluate(() => document.title)'",
        '  await worker.run(() => text)',
        '  await evaluate(() => document.title)',
        '  await page.evaluate()',
        "  await page.$eval('#a')",
        '  await page.evaluate(readTitle)',
        '}',
      ]),
    })
    const scan = webPageCodeScan(root, parsePageCalls)

    expect(scan.calls).toEqual([
      {
        file: NODE_FILE,
        line: 9,
        method: 'evaluate',
        code: {
          kind: 'name',
          name: 'readTitle',
          specifier: './page/title.js',
          imported: 'readTitle',
        },
      },
    ])
    expect(findWebPageCodeOffenders(scan)).toEqual([])
  })

  it('does not report a file under __tests__ that hands a page call an inline function', () => {
    const root = webProject({
      [NODE_FILE]: source([
        "import { readTitle } from './page/title.js'",
        'export const read = (page) => page.evaluate(readTitle)',
      ]),
      [TEST_FILE]: source(['export const probe = (page) => page.evaluate(() => document.title)']),
    })
    const scan = webPageCodeScan(root, parsePageCalls)

    expect(scan.files).toEqual([NODE_FILE])
    expect(findWebPageCodeOffenders(scan)).toEqual([])
  })

  it('reports that it checked nothing when no page call was read', () => {
    const empty = webProject({
      [NODE_FILE]: source(['export const read = (page) => page.evaluate()']),
    })

    expect(offendersOf(tempRoot())).toEqual([CHECKED_NOTHING])
    expect(offendersOf(empty)).toEqual([CHECKED_NOTHING])
    expect(findWebPageCodeOffenders({ files: [NODE_FILE], calls: [], pageModules: [] })).toEqual([
      CHECKED_NOTHING,
    ])
  })

  it('decides each call of a scan it is handed by what its code argument is, where a name is imported from and what the page module it names exports', () => {
    const nested = 'packages/web/src/sub/reader.ts'
    const title = 'packages/web/src/page/title.ts'
    const pageName = (specifier: string, imported: string) => ({
      kind: 'name' as const,
      name: 'readTitle',
      specifier,
      imported,
    })
    const calls = [
      { file: NODE_FILE, line: 2, method: 'evaluate', code: { kind: 'member-read' as const } },
      { file: NODE_FILE, line: 3, method: 'evaluate', code: { kind: 'other' as const } },
      { file: nested, line: 4, method: '$eval', code: pageName('../page/title.js', 'readTitle') },
      { file: nested, line: 5, method: 'evaluate', code: pageName('./page/title.js', 'readTitle') },
      {
        file: nested,
        line: 6,
        method: 'evaluate',
        code: pageName('@vostride/agent-qa-web/page', 'readTitle'),
      },
      { file: nested, line: 7, method: 'evaluate', code: pageName('../page/title.js', 'TITLE') },
      { file: nested, line: 8, method: 'evaluate', code: pageName('../page/gone.js', 'readTitle') },
      {
        file: nested,
        line: 9,
        method: 'evaluate',
        code: { kind: 'name' as const, name: 'readTitle', specifier: '../page/title.js' },
      },
    ]
    const pageModules = [{ file: title, functions: ['readTitle'] }]

    expect(findWebPageCodeOffenders({ files: [NODE_FILE, nested], calls, pageModules })).toEqual([
      offender(NODE_FILE, 3, 'evaluate', 'an expression that is neither'),
      offender(nested, 5, 'evaluate', notImported('readTitle')),
      offender(nested, 6, 'evaluate', notImported('readTitle')),
      offender(nested, 7, 'evaluate', notAFunction('readTitle', title)),
      offender(nested, 8, 'evaluate', notAFunction('readTitle', 'a page module')),
      offender(nested, 9, 'evaluate', notAFunction('readTitle', title)),
    ])
    expect(
      findWebPageCodeOffenders({ files: [nested], calls: calls.slice(2, 3), pageModules: [] }),
    ).toEqual([offender(nested, 4, '$eval', noPageModule('readTitle'))])
  })

  it("reads the real web package's Node-side sources and reports nothing", () => {
    expect(offendersOf(repoRoot)).toEqual([])
  })
})
