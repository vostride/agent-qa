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

function source(lines: string[]): string {
  return [...lines, ''].join('\n')
}

function offender(file: string, line: number, method: string, what: string): string {
  return (
    `web-page-code-owner: ${file}:${line} hands ${method}() ${what};` +
    ' code that runs in the page is a function imported from packages/web/src/page'
  )
}

function notImported(name: string): string {
  return `${name}, which the file does not import from the page folder`
}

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
        'export const read = (page) => page.evaluate(titles)',
      ]),
    })

    expect(offendersOf(root)).toEqual([])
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
        code: { kind: 'name', name: 'readTitle', specifier: './page/title.js' },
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
    expect(findWebPageCodeOffenders({ files: [NODE_FILE], calls: [] })).toEqual([CHECKED_NOTHING])
  })

  it('decides each call of a scan it is handed by what its code argument is and where a name is imported from', () => {
    const nested = 'packages/web/src/sub/reader.ts'
    expect(
      findWebPageCodeOffenders({
        files: [NODE_FILE, nested],
        calls: [
          { file: NODE_FILE, line: 2, method: 'evaluate', code: { kind: 'member-read' } },
          { file: NODE_FILE, line: 3, method: 'evaluate', code: { kind: 'other' } },
          {
            file: nested,
            line: 4,
            method: '$eval',
            code: { kind: 'name', name: 'readTitle', specifier: '../page/title.js' },
          },
          {
            file: nested,
            line: 5,
            method: 'evaluate',
            code: { kind: 'name', name: 'readTitle', specifier: './page/title.js' },
          },
          {
            file: nested,
            line: 6,
            method: 'evaluate',
            code: { kind: 'name', name: 'readTitle', specifier: '@vostride/agent-qa-web/page' },
          },
        ],
      }),
    ).toEqual([
      offender(NODE_FILE, 3, 'evaluate', 'an expression that is neither'),
      offender(nested, 5, 'evaluate', notImported('readTitle')),
      offender(nested, 6, 'evaluate', notImported('readTitle')),
    ])
  })

  it("reads the real web package's Node-side sources and reports nothing", () => {
    expect(offendersOf(repoRoot)).toEqual([])
  })
})
