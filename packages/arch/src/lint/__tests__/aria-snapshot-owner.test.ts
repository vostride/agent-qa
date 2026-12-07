import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import {
  ARIA_SNAPSHOT_OWNER_FILE,
  scanAriaSnapshotOwner,
  findAriaSnapshotOwnerOffenders,
} from '../aria-snapshot-owner.js'

const testDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(testDir, '..', '..', '..', '..', '..')

const OTHER = 'packages/reader/src/screen.ts'
const TAKES_SNAPSHOT = "const snapshot = await page.ariaSnapshotJSON({ mode: 'ai' })"

function offender(file: string, line: number): string {
  return (
    `aria-snapshot-owner: ${file}:${line} names the aria snapshot API;` +
    ` only ${ARIA_SNAPSHOT_OWNER_FILE} takes an aria snapshot`
  )
}

const roots: string[] = []

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'agent-qa-arch-aria-snapshot-owner-'))
  roots.push(root)
  return root
}

afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixtureRoot(files: Record<string, string>): string {
  const root = tempRoot()
  const written = {
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    'packages/web/package.json': '{ "name": "web" }\n',
    'packages/reader/package.json': '{ "name": "reader" }\n',
    [ARIA_SNAPSHOT_OWNER_FILE]: `${TAKES_SNAPSHOT}\n`,
    [OTHER]: "export const screen = 'home'\n",
    ...files,
  }
  for (const [file, source] of Object.entries(written)) {
    const absFile = join(root, file)
    mkdirSync(dirname(absFile), { recursive: true })
    writeFileSync(absFile, source)
  }
  return root
}

function offendersOnDisk(root: string): string[] {
  return findAriaSnapshotOwnerOffenders(scanAriaSnapshotOwner(root))
}

describe('only the web observation module takes an aria snapshot', () => {
  it('reports a second file that names the API, with its repository path and line', () => {
    const root = fixtureRoot({
      [OTHER]: ["import type { Page } from 'playwright-core'", '', TAKES_SNAPSHOT, ''].join('\n'),
    })

    expect(offendersOnDisk(root)).toEqual([offender(OTHER, 3)])
    expect(
      findAriaSnapshotOwnerOffenders({
        filesRead: 2,
        hits: [
          { file: ARIA_SNAPSHOT_OWNER_FILE, line: 2 },
          { file: OTHER, line: 7 },
        ],
      }),
    ).toEqual([offender(OTHER, 7)])
  })

  it('does not report a comment line or a line inside a block comment that names it', () => {
    const root = fixtureRoot({
      [OTHER]: [
        '// The tree comes from page.ariaSnapshotJSON in the observation module.',
        '/*',
        ' * Never call ariaSnapshot here: it empties the ref map.',
        ' */',
        "export const screen = 'home'",
        '',
      ].join('\n'),
    })

    expect(offendersOnDisk(root)).toEqual([])
  })

  it('does not report a file under __tests__ that names it', () => {
    const root = fixtureRoot({
      'packages/reader/src/__tests__/screen.test.ts': `${TAKES_SNAPSHOT}\n`,
    })

    expect(scanAriaSnapshotOwner(root).hits.map((hit) => hit.file)).toEqual([
      ARIA_SNAPSHOT_OWNER_FILE,
    ])
    expect(offendersOnDisk(root)).toEqual([])
  })

  it('reports that it checked nothing when the owner module does not name the API', () => {
    const root = fixtureRoot({
      [ARIA_SNAPSHOT_OWNER_FILE]: "export const observed = 'tree'\n",
    })
    const checkedNothing =
      `aria-snapshot-owner: ${ARIA_SNAPSHOT_OWNER_FILE} does not name the aria snapshot API,` +
      ' so the rule checked nothing'

    expect(offendersOnDisk(root)).toEqual([checkedNothing])
    expect(
      findAriaSnapshotOwnerOffenders({ filesRead: 2, hits: [{ file: OTHER, line: 4 }] }),
    ).toEqual([checkedNothing, offender(OTHER, 4)])
  })

  it('reports that it checked nothing when no source file was scanned', () => {
    const root = tempRoot()
    writeFileSync(join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n")
    mkdirSync(join(root, 'packages', 'web'), { recursive: true })
    writeFileSync(join(root, 'packages', 'web', 'package.json'), '{ "name": "web" }\n')
    const checkedNothing =
      'aria-snapshot-owner: no source file was scanned, so the rule checked nothing'

    expect(offendersOnDisk(root)).toEqual([checkedNothing])
    expect(findAriaSnapshotOwnerOffenders({ filesRead: 0, hits: [] })).toEqual([checkedNothing])
  })

  it("scans the real repository's every workspace member and reports nothing", () => {
    const scan = scanAriaSnapshotOwner(repoRoot)

    expect(scan.filesRead).toBeGreaterThan(0)
    expect(scan.hits.map((hit) => hit.file)).toContain(ARIA_SNAPSHOT_OWNER_FILE)
    expect(findAriaSnapshotOwnerOffenders(scan)).toEqual([])
  })
})
