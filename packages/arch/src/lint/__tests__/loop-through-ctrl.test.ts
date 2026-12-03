import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import type { SpecifierHit } from '../extract-specifiers.js'
import {
  LOOP_THROUGH_CTRL_FORBIDDEN_SPECIFIER,
  LOOP_THROUGH_CTRL_LOOP_DIR,
  LOOP_THROUGH_CTRL_PACKAGE_DIR,
  LOOP_THROUGH_CTRL_SELF_PACKAGE_NAME,
  findLoopThroughCtrlOffenders,
  loopThroughCtrlClosureOf,
  loopThroughCtrlModules,
} from '../loop-through-ctrl.js'
import type { ResumePathModule } from '../resume-path-model-free.js'

const testDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(testDir, '..', '..', '..', '..', '..')

const ADAPTER = LOOP_THROUGH_CTRL_FORBIDDEN_SPECIFIER
const LOOP_INDEX = `${LOOP_THROUGH_CTRL_LOOP_DIR}/index.ts`
const LOOP_TYPES = `${LOOP_THROUGH_CTRL_LOOP_DIR}/types.ts`
const RESULT = `${LOOP_THROUGH_CTRL_PACKAGE_DIR}/src/result.ts`
const BRIDGE = `${LOOP_THROUGH_CTRL_PACKAGE_DIR}/src/run/bridge.ts`
const BRIDGE_TYPES = `${LOOP_THROUGH_CTRL_PACKAGE_DIR}/src/run/bridge-types.ts`
const UNREACHED = `${LOOP_THROUGH_CTRL_PACKAGE_DIR}/src/run/member-runner.ts`

function hit(specifier: string, file: string, line = 1): SpecifierHit {
  return { specifier, file, line }
}

function module_(file: string, specifiers: readonly SpecifierHit[]): ResumePathModule {
  return { file, specifiers }
}

function adapterOffender(file: string, line: number, entry: string): string {
  return (
    `loop-through-ctrl: ${file}:${line} names ${ADAPTER} (reached from ${entry});` +
    ' the loop reaches a platform adapter only through the ctrl session'
  )
}

function cleanModules(): ResumePathModule[] {
  return [
    module_(LOOP_INDEX, [
      hit('@vostride/agent-qa-ctrl', LOOP_INDEX, 1),
      hit('./types.js', LOOP_INDEX, 2),
      hit('../result.js', LOOP_INDEX, 3),
    ]),
    module_(LOOP_TYPES, [hit('@vostride/agent-qa-schema', LOOP_TYPES, 1)]),
    module_(RESULT, [hit('@vostride/agent-qa-schema', RESULT, 1)]),
  ]
}

function withSpecifier(
  modules: ResumePathModule[],
  file: string,
  specifier: string,
  line: number,
): ResumePathModule[] {
  return modules.map((module) =>
    module.file === file
      ? module_(file, [...module.specifiers, hit(specifier, file, line)])
      : module,
  )
}

const roots: string[] = []

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'agent-qa-arch-loop-through-ctrl-'))
  roots.push(root)
  return root
}

afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixtureRoot(files: Record<string, string>): string {
  const root = tempRoot()
  const written = {
    'src/loop/index.ts': "import type { StepResult } from '../result.js'\n",
    'src/result.ts': "import { z } from 'zod'\n",
    ...files,
  }
  for (const [file, source] of Object.entries(written)) {
    const absFile = join(root, LOOP_THROUGH_CTRL_PACKAGE_DIR, file)
    mkdirSync(dirname(absFile), { recursive: true })
    writeFileSync(absFile, source)
  }
  return root
}

function offendersOnDisk(root: string): string[] {
  return findLoopThroughCtrlOffenders(loopThroughCtrlModules(root))
}

describe('the loop reaches an adapter only through the ctrl core', () => {
  it('reports a loop file that imports a value from the adapter entry, naming the file', () => {
    const modules = withSpecifier(cleanModules(), LOOP_TYPES, ADAPTER, 4)

    expect(findLoopThroughCtrlOffenders(modules)).toEqual([
      adapterOffender(LOOP_TYPES, 4, LOOP_INDEX),
    ])
  })

  it('reports a loop file read from disk that imports only a type from the adapter entry', () => {
    const root = fixtureRoot({
      'src/loop/index.ts': [
        "import type { StepResult } from '../result.js'",
        "import type { PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'",
        '',
      ].join('\n'),
    })

    expect(offendersOnDisk(root)).toEqual([adapterOffender(LOOP_INDEX, 2, LOOP_INDEX)])
  })

  const unquotedOrSplit: { shape: string; lines: string[]; line: number }[] = [
    {
      shape: 'a backtick dynamic import',
      lines: ['const adapter = await import(`@vostride/agent-qa-ctrl/adapter`)'],
      line: 2,
    },
    {
      shape: 'a dynamic import with an options argument',
      lines: ["const adapter = await import('@vostride/agent-qa-ctrl/adapter', { with: {} })"],
      line: 2,
    },
    {
      shape: 'a dynamic import with the literal on the next line',
      lines: ['const adapter = await import(', "  '@vostride/agent-qa-ctrl/adapter'", ')'],
      line: 3,
    },
    {
      shape: 'a static import with the literal on the line after `from`',
      lines: ['import type { PlatformAdapter } from', "  '@vostride/agent-qa-ctrl/adapter'"],
      line: 3,
    },
  ]

  for (const { shape, lines, line } of unquotedOrSplit) {
    it(`reports a loop file read from disk that names the adapter entry in ${shape}`, () => {
      const root = fixtureRoot({
        'src/loop/index.ts': [
          "import type { StepResult } from '../result.js'",
          ...lines,
          '',
        ].join('\n'),
      })

      expect(offendersOnDisk(root)).toEqual([adapterOffender(LOOP_INDEX, line, LOOP_INDEX)])
    })
  }

  it('does not report a comment line that names the adapter entry', () => {
    const root = fixtureRoot({
      'src/loop/index.ts': [
        "import type { StepResult } from '../result.js'",
        '// The port lives in @vostride/agent-qa-ctrl/adapter.',
        '/*',
        ' * Adapters import it from @vostride/agent-qa-ctrl/adapter.',
        ' */',
        '',
      ].join('\n'),
    })

    expect(offendersOnDisk(root)).toEqual([])
  })

  it('reports a runner file outside the loop that names the adapter entry two imports away', () => {
    const modules = [
      ...withSpecifier(cleanModules(), LOOP_INDEX, '../run/bridge.js', 4),
      module_(BRIDGE, [hit('./bridge-types.js', BRIDGE, 1)]),
      module_(BRIDGE_TYPES, [hit(ADAPTER, BRIDGE_TYPES, 2)]),
    ]

    expect(findLoopThroughCtrlOffenders(modules)).toEqual([
      adapterOffender(BRIDGE_TYPES, 2, LOOP_INDEX),
    ])
  })

  it('does not report a loop that imports the main entry and the testing entry', () => {
    const modules = withSpecifier(cleanModules(), LOOP_TYPES, '@vostride/agent-qa-ctrl/testing', 2)

    expect(findLoopThroughCtrlOffenders(modules)).toEqual([])
  })

  it('accepts a loop file read from disk that imports the main entry', () => {
    const root = fixtureRoot({
      'src/loop/index.ts': [
        "import type { StepResult } from '../result.js'",
        "import type { ActionResult } from '@vostride/agent-qa-ctrl'",
        '',
      ].join('\n'),
    })

    expect(offendersOnDisk(root)).toEqual([])
  })

  it('does not report a runner file naming the adapter entry that no loop file reaches', () => {
    const modules = [...cleanModules(), module_(UNREACHED, [hit(ADAPTER, UNREACHED, 3)])]

    expect(loopThroughCtrlClosureOf(modules).files).not.toContain(UNREACHED)
    expect(findLoopThroughCtrlOffenders(modules)).toEqual([])
  })

  it('does not report a test file under __tests__ that names the adapter entry', () => {
    const harness = 'src/loop/__tests__/loop-harness.ts'
    const root = fixtureRoot({
      [harness]: "import type { PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'\n",
    })

    expect(loopThroughCtrlModules(root).map((module) => module.file)).not.toContain(
      `${LOOP_THROUGH_CTRL_PACKAGE_DIR}/${harness}`,
    )
    expect(offendersOnDisk(root)).toEqual([])
  })

  it('reports that it scanned nothing when no loop file is found', () => {
    const modules = cleanModules().filter((module) => module.file === RESULT)

    const offenders = findLoopThroughCtrlOffenders(modules)
    expect(offenders).toHaveLength(1)
    expect(offenders[0]).toContain(`no file under ${LOOP_THROUGH_CTRL_LOOP_DIR}`)
  })

  it('reports a closure that reaches no file beyond its entries', () => {
    const modules = cleanModules().filter((module) => module.file === LOOP_TYPES)

    const offenders = findLoopThroughCtrlOffenders(modules)
    expect(offenders).toHaveLength(1)
    expect(offenders[0]).toContain('reaches no file outside')
  })

  it('reports a relative import it cannot resolve', () => {
    const modules = withSpecifier(cleanModules(), LOOP_INDEX, './not-scanned.js', 7)

    const offenders = findLoopThroughCtrlOffenders(modules)
    expect(offenders).toHaveLength(1)
    expect(offenders[0]).toContain(`${LOOP_INDEX}:7`)
    expect(offenders[0]).toContain('./not-scanned.js')
    expect(offenders[0]).toContain('could not be resolved')
  })

  it("scans the runner's real sources, reaches past the loop and reports nothing", () => {
    const manifest = JSON.parse(
      readFileSync(join(repoRoot, LOOP_THROUGH_CTRL_PACKAGE_DIR, 'package.json'), 'utf8'),
    ) as { name: string }
    expect(LOOP_THROUGH_CTRL_SELF_PACKAGE_NAME).toBe(manifest.name)

    const modules = loopThroughCtrlModules(repoRoot)
    const closure = loopThroughCtrlClosureOf(modules)
    expect(closure.files).toContain(LOOP_INDEX)
    expect(closure.files).toContain(RESULT)
    expect(closure.unresolved).toEqual([])

    expect(findLoopThroughCtrlOffenders(modules)).toEqual([])
  })
})
