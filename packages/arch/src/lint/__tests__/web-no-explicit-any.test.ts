import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { findWebExplicitAnyOffenders, webExplicitAnyScan } from '../web-no-explicit-any.js'
import { parseProject } from './typescript-parser.js'

const testDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(testDir, '..', '..', '..', '..', '..')

const NODE_FILE = 'packages/web/src/reader.ts'
const PAGE_FILE = 'packages/web/src/page/probe.ts'

const NODE_TSCONFIG = JSON.stringify({
  compilerOptions: { target: 'ES2022', module: 'NodeNext', strict: true, noEmit: true },
  include: ['src'],
  exclude: ['src/page'],
})
const PAGE_TSCONFIG = JSON.stringify({
  compilerOptions: { target: 'ES2022', module: 'NodeNext', strict: true, noEmit: true },
  include: ['.'],
})

// Lines 2 and 3 hold an explicit any; every other line only looks like one.
const LOOK_ALIKES = [
  "export const anyOf = ['a', 'b']",
  'export const cast = (JSON.parse("{}") as any).field',
  'export function read(value: any): string {',
  '  // any in a comment is not a type',
  "  const text = 'as any, : any'",
  '  const pattern = /as any|: any/',
  '  return `${text}${String(pattern)}${String(value)}`',
  '}',
  '',
].join('\n')

function offender(file: string, line: number): string {
  return (
    `web-no-explicit-any: ${file}:${line} has an explicit any;` +
    ' packages/web/src has none outside tests'
  )
}

const CHECKED_NOTHING =
  'web-no-explicit-any: no source file of packages/web was read, so the rule checked nothing'

const roots: string[] = []

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'agent-qa-arch-web-no-explicit-any-'))
  roots.push(root)
  return root
}

afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function writeAll(root: string, files: Record<string, string>): string {
  for (const [file, source] of Object.entries(files)) {
    const absFile = join(root, file)
    mkdirSync(dirname(absFile), { recursive: true })
    writeFileSync(absFile, source)
  }
  return root
}

function webProject(files: Record<string, string>): string {
  return writeAll(tempRoot(), {
    'packages/web/tsconfig.json': NODE_TSCONFIG,
    'packages/web/src/page/tsconfig.json': PAGE_TSCONFIG,
    [NODE_FILE]: "export const reader = 'tree'\n",
    [PAGE_FILE]: 'export function probe(): number {\n  return 1\n}\n',
    ...files,
  })
}

describe('the web package sources hold no explicit any', () => {
  it('reports a cast to any and a parameter annotated any, each with its file and line', () => {
    const root = webProject({ [NODE_FILE]: LOOK_ALIKES })

    expect(findWebExplicitAnyOffenders(webExplicitAnyScan(root, parseProject))).toEqual([
      offender(NODE_FILE, 2),
      offender(NODE_FILE, 3),
    ])
  })

  it('does not report any in a comment, a string, a regular expression or the name anyOf', () => {
    const root = webProject({ [PAGE_FILE]: LOOK_ALIKES })
    const scan = webExplicitAnyScan(root, parseProject)

    expect(scan.files).toEqual([PAGE_FILE, NODE_FILE])
    expect(scan.places).toEqual([
      { file: PAGE_FILE, line: 2 },
      { file: PAGE_FILE, line: 3 },
    ])
  })

  it('does not report a file under __tests__ that holds an explicit any', () => {
    const root = webProject({
      'packages/web/src/__tests__/reader.test.ts': LOOK_ALIKES,
      'packages/web/src/page/__tests__/probe.test.ts': LOOK_ALIKES,
    })
    const scan = webExplicitAnyScan(root, parseProject)

    expect(scan.files).toEqual([PAGE_FILE, NODE_FILE])
    expect(findWebExplicitAnyOffenders(scan)).toEqual([])
  })

  it('reports that it checked nothing when no source file was read', () => {
    const root = tempRoot()

    expect(findWebExplicitAnyOffenders(webExplicitAnyScan(root, parseProject))).toEqual([
      CHECKED_NOTHING,
    ])
    expect(findWebExplicitAnyOffenders({ files: [], places: [] })).toEqual([CHECKED_NOTHING])
    expect(
      findWebExplicitAnyOffenders({ files: [], places: [{ file: NODE_FILE, line: 4 }] }),
    ).toEqual([CHECKED_NOTHING])
  })

  it('reports each place of a scan it is handed, and nothing for a clean one', () => {
    expect(
      findWebExplicitAnyOffenders({
        files: [PAGE_FILE, NODE_FILE],
        places: [
          { file: PAGE_FILE, line: 9 },
          { file: NODE_FILE, line: 2 },
        ],
      }),
    ).toEqual([offender(PAGE_FILE, 9), offender(NODE_FILE, 2)])
    expect(findWebExplicitAnyOffenders({ files: [NODE_FILE], places: [] })).toEqual([])
  })

  it("reads both of the real web package's programs and reports nothing", () => {
    const scan = webExplicitAnyScan(repoRoot, parseProject)

    expect(scan.files.some((file) => file.startsWith('packages/web/src/page/'))).toBe(true)
    expect(scan.files.some((file) => !file.startsWith('packages/web/src/page/'))).toBe(true)
    expect(findWebExplicitAnyOffenders(scan)).toEqual([])
  })
})
