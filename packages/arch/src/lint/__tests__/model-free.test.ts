import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import {
  AGENT_QA_CTRL_INTERNAL_DEPENDENCIES,
  AGENT_QA_CTRL_OWNERSHIP_CONTRACT,
  AGENT_QA_CTRL_PACKAGE_CLASSES,
} from '../../../../ctrl/src/ownership-contract.js'
import { ARCH_MANIFEST } from '../../manifest.js'
import type { OwnershipContract, PackageClass } from '../../contract-types.js'
import type { SpecifierHit } from '../extract-specifiers.js'
import {
  findModelFreeOffenders,
  modelFreeClosure,
  modelFreeFiles,
  modelLiteralsInSource,
} from '../model-free.js'
import type { ModelFreeFile } from '../model-free.js'

const testDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(testDir, '..', '..', '..', '..', '..')

// Assembled from parts, as in the other model rules' tests.
const MODEL_PACKAGE = ['@vostride/agent', 'qa', 'model'].join('-')
const SCHEMA_PACKAGE = '@vostride/agent-qa-schema'
const ARCH_PACKAGE = '@vostride/agent-qa-arch'

const ROOT = '@vostride/agent-qa-fixture-root'
const ROOT_DIR = 'packages/fixture-root'
const DEP = '@vostride/agent-qa-fixture-dep'
const DEP_DIR = 'packages/fixture-dep'
const DEEP = '@vostride/agent-qa-fixture-deep'
const DEEP_DIR = 'packages/fixture-deep'

const ROOT_SOURCE = `${ROOT_DIR}/src/index.ts`
const ROOT_TEST = `${ROOT_DIR}/src/__tests__/index.test.ts`
const ROOT_CONFIG = `${ROOT_DIR}/vitest.config.ts`
const DEP_SOURCE = `${DEP_DIR}/src/index.ts`
const DEEP_SOURCE = `${DEEP_DIR}/src/index.ts`

function contract(
  packageName: string,
  packageDir: string,
  packageClasses: readonly PackageClass[],
  internalDependencies: readonly string[] = [],
): OwnershipContract {
  return {
    packageName,
    packageDir,
    packageClasses,
    allowedResponsibilities: [],
    forbiddenResponsibilities: [],
    externalDependencies: [],
    internalDependencies,
  }
}

function hit(specifier: string, file: string, line = 1): SpecifierHit {
  return { specifier, file, line }
}

function scanned(file: string, ...specifiers: string[]): ModelFreeFile {
  return {
    file,
    specifiers: specifiers.map((specifier, index) => hit(specifier, file, index + 1)),
    literals: [],
  }
}

const roots: string[] = []

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'agent-qa-arch-model-free-'))
  roots.push(root)
  return root
}

afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixtureRoot(files: Record<string, string>): string {
  const root = tempRoot()
  const written = { 'src/index.ts': "import { z } from 'zod'\n", ...files }
  for (const [file, source] of Object.entries(written)) {
    const absFile = join(root, ROOT_DIR, file)
    mkdirSync(dirname(absFile), { recursive: true })
    writeFileSync(absFile, source)
  }
  return root
}

function offendersOnDisk(root: string): string[] {
  return findModelFreeOffenders(
    [contract(ROOT, ROOT_DIR, AGENT_QA_CTRL_PACKAGE_CLASSES)],
    modelFreeFiles(root),
  )
}

function literalOffender(file: string, line: number, specifier: string, entry: string): string {
  return `model-free: ${ROOT_DIR} | ${ROOT_DIR}/${file}:${line} | string literal ${specifier} | modelFree forbids ${entry} (in the dependency closure of ${ROOT})`
}

function cleanContracts(): OwnershipContract[] {
  return [
    contract(ROOT, ROOT_DIR, AGENT_QA_CTRL_PACKAGE_CLASSES, [DEP]),
    contract(DEP, DEP_DIR, ['browserSafe'], [DEEP]),
    contract(DEEP, DEEP_DIR, ['browserSafe']),
  ]
}

function cleanFiles(): Map<string, ModelFreeFile[]> {
  return new Map([
    [
      ROOT_DIR,
      [
        scanned(ROOT_SOURCE, 'zod', DEP, './tools/keys.js'),
        scanned(ROOT_TEST, 'vitest', '../index.js', `${ROOT}/testing`, DEEP, ARCH_PACKAGE),
        scanned(ROOT_CONFIG, 'vitest/config'),
      ],
    ],
    [DEP_DIR, [scanned(DEP_SOURCE, 'zod', DEEP, ARCH_PACKAGE, '../shared/values.js')]],
    [DEEP_DIR, [scanned(DEEP_SOURCE, 'zod')]],
  ])
}

function filesFrom(files: Map<string, ModelFreeFile[]>) {
  return (packageDir: string): readonly ModelFreeFile[] => files.get(packageDir) ?? []
}

function withFile(
  files: Map<string, ModelFreeFile[]>,
  packageDir: string,
  file: ModelFreeFile,
): Map<string, ModelFreeFile[]> {
  files.set(packageDir, [...(files.get(packageDir) ?? []), file])
  return files
}

describe('a model-free package and everything it depends on name no model package', () => {
  it('reports a type-only import of ai in a test file read from disk', () => {
    const file = 'src/__tests__/types.test.ts'
    const root = fixtureRoot({
      [file]: [
        "import { expect, it } from 'vitest'",
        "import { z } from 'zod'",
        '',
        "import type { LanguageModel } from 'ai'",
        '',
      ].join('\n'),
    })

    expect(offendersOnDisk(root)).toEqual([
      `model-free: ${ROOT_DIR} | ${ROOT_DIR}/${file}:4 | ai | modelFree forbids ai (in the dependency closure of ${ROOT})`,
    ])
  })

  it('reports a provider SDK in a source file of a dependency', () => {
    const file = `${DEP_DIR}/src/provider.ts`
    const files = withFile(cleanFiles(), DEP_DIR, scanned(file, '@ai-sdk/openai'))

    const offenders = findModelFreeOffenders(cleanContracts(), filesFrom(files))
    expect(offenders).toHaveLength(1)
    expect(offenders[0]).toContain(`${DEP_DIR} | ${file}:1 | @ai-sdk/openai`)
    expect(offenders[0]).toContain(`(in the dependency closure of ${ROOT})`)
  })

  it('reports the model package in a dependency of a dependency', () => {
    const file = `${DEEP_DIR}/src/model.ts`
    const files = withFile(cleanFiles(), DEEP_DIR, scanned(file, 'zod', MODEL_PACKAGE))

    const offenders = findModelFreeOffenders(cleanContracts(), filesFrom(files))
    expect(offenders).toEqual([
      `model-free: ${DEEP_DIR} | ${file}:2 | ${MODEL_PACKAGE} | modelFree forbids ${MODEL_PACKAGE} (in the dependency closure of ${ROOT})`,
    ])
  })

  it('reports a subpath of ai and a model import in a root config file', () => {
    const files = cleanFiles()
    files.set(ROOT_DIR, [
      scanned(ROOT_SOURCE, 'ai/test'),
      scanned(ROOT_CONFIG, `${MODEL_PACKAGE}/middleware`),
    ])

    const offenders = findModelFreeOffenders(cleanContracts(), filesFrom(files))
    expect(offenders).toHaveLength(2)
    expect(offenders[0]).toContain(`${ROOT_SOURCE}:1 | ai/test | modelFree forbids ai`)
    expect(offenders[1]).toContain(`${ROOT_CONFIG}:1 | ${MODEL_PACKAGE}/middleware`)
  })

  it('reports a dependency that has no ownership contract, naming both packages', () => {
    const contracts = [
      contract(ROOT, ROOT_DIR, AGENT_QA_CTRL_PACKAGE_CLASSES, [DEP, '@vostride/agent-qa-gone']),
      ...cleanContracts().slice(1),
    ]

    expect(findModelFreeOffenders(contracts, filesFrom(cleanFiles()))).toEqual([
      `model-free: ${ROOT} depends on @vostride/agent-qa-gone, which has no ownership contract in the manifest`,
    ])
  })

  it('names every package in the closure that depends on a package with no contract', () => {
    const gone = '@vostride/agent-qa-gone'
    const contracts = [
      contract(ROOT, ROOT_DIR, AGENT_QA_CTRL_PACKAGE_CLASSES, [DEP, gone]),
      contract(DEP, DEP_DIR, ['browserSafe'], [DEEP, gone]),
      contract(DEEP, DEEP_DIR, ['browserSafe']),
    ]

    expect(modelFreeClosure(contracts[0]!, contracts).missing).toEqual([
      { dependent: ROOT, dependency: gone },
      { dependent: DEP, dependency: gone },
    ])
    expect(findModelFreeOffenders(contracts, filesFrom(cleanFiles()))).toEqual([
      `model-free: ${ROOT} depends on ${gone}, which has no ownership contract in the manifest`,
      `model-free: ${DEP} depends on ${gone}, which has no ownership contract in the manifest`,
    ])
  })

  it('reports a package in the closure that has no scanned file', () => {
    const files = cleanFiles()
    files.delete(DEEP_DIR)

    expect(findModelFreeOffenders(cleanContracts(), filesFrom(files))).toEqual([
      `model-free: ${DEEP_DIR} has no scanned file`,
    ])
  })

  it('accepts a closure that names only zod, its own packages, arch and relative files', () => {
    expect(findModelFreeOffenders(cleanContracts(), filesFrom(cleanFiles()))).toEqual([])
  })

  it('reports a workspace package outside the closure that a test file imports', () => {
    const outside = '@vostride/agent-qa-fixture-outside'
    const outsideDir = 'packages/fixture-outside'
    const contracts = [...cleanContracts(), contract(outside, outsideDir, ['browserSafe'])]
    const file = `${ROOT_DIR}/src/__tests__/outside.test.ts`
    const files = withFile(cleanFiles(), outsideDir, scanned(`${outsideDir}/src/index.ts`, 'ai'))
    withFile(files, ROOT_DIR, scanned(file, 'vitest', outside, `${outside}/egress`))

    expect(findModelFreeOffenders(contracts, filesFrom(files))).toEqual([
      `model-free: ${ROOT_DIR} | ${file}:2 | ${outside} | not in the dependency closure of ${ROOT}`,
      `model-free: ${ROOT_DIR} | ${file}:3 | ${outside}/egress | not in the dependency closure of ${ROOT}`,
    ])
  })

  it('reports a workspace package outside the closure that a dependency imports', () => {
    const file = `${DEEP_DIR}/src/__tests__/runner.test.ts`
    const files = withFile(cleanFiles(), DEEP_DIR, scanned(file, '@vostride/agent-qa-runner'))

    expect(findModelFreeOffenders(cleanContracts(), filesFrom(files))).toEqual([
      `model-free: ${DEEP_DIR} | ${file}:1 | @vostride/agent-qa-runner | not in the dependency closure of ${ROOT}`,
    ])
  })

  it('does not read a longer package name as ai', () => {
    const files = withFile(
      cleanFiles(),
      ROOT_DIR,
      scanned(`${ROOT_DIR}/src/names.ts`, 'aid', 'airtable'),
    )

    expect(findModelFreeOffenders(cleanContracts(), filesFrom(files))).toEqual([])
  })

  it('never starts from a package without the class', () => {
    const other = '@vostride/agent-qa-fixture-other'
    const otherDir = 'packages/fixture-other'
    const contracts = [...cleanContracts(), contract(other, otherDir, ['providerNeutral'])]
    const files = withFile(
      cleanFiles(),
      otherDir,
      scanned(`${otherDir}/src/index.ts`, 'ai', MODEL_PACKAGE),
    )

    expect(findModelFreeOffenders(contracts, filesFrom(files))).toEqual([])
  })

  it('ends the walk at a cycle and reports each package once', () => {
    const contracts = [
      contract(ROOT, ROOT_DIR, AGENT_QA_CTRL_PACKAGE_CLASSES, [DEP]),
      contract(DEP, DEP_DIR, ['browserSafe'], [DEEP]),
      contract(DEEP, DEEP_DIR, ['browserSafe'], [DEP]),
    ]
    const closure = modelFreeClosure(contracts[0]!, contracts)
    expect(closure.packages.map(pkg => pkg.packageName)).toEqual([ROOT, DEP, DEEP])
    expect(closure.missing).toEqual([])

    const file = `${DEEP_DIR}/src/provider.ts`
    const files = withFile(cleanFiles(), DEEP_DIR, scanned(file, '@ai-sdk/anthropic'))
    expect(findModelFreeOffenders(contracts, filesFrom(files))).toHaveLength(1)
  })
})

describe('a model package named in a string, whatever the syntax around it', () => {
  const file = 'src/__tests__/mocked.test.ts'

  it.each<[form: string, source: string[], line: number]>([
    ['a dynamic import split across lines', ['await import(', "  'ai'", ')'], 2],
    ['a dynamic import in backticks', ['await import(`ai`)'], 1],
    ['a dynamic import with attributes', ["await import('ai', { with: { type: 'json' } })"], 1],
    ['a dynamic import after a comment', ["await import(/* note */ 'ai')"], 1],
    ['a module mock', ["import { vi } from 'vitest'", "vi.mock('ai', () => ({}))"], 2],
    ['the actual module behind a mock', ["await vi.importActual('ai')"], 1],
    ['a resolved module path', ["import.meta.resolve('ai')"], 1],
    ['an import between two block comments', ["/* pragma */ import { x } from 'ai' /* note */"], 1],
    ['an import whose specifier is on the next line', ['import { x } from', "  'ai'"], 2],
  ])('reports %s', (_form, source, line) => {
    const root = fixtureRoot({ [file]: `${source.join('\n')}\n` })

    expect(offendersOnDisk(root)).toEqual([literalOffender(file, line, 'ai', 'ai')])
  })

  it('reports a provider SDK, a subpath of ai and the model package in each quote style', () => {
    const root = fixtureRoot({
      [file]: [
        'const provider = `@ai-sdk/openai`',
        'const helpers = "ai/test"',
        `const model = '${MODEL_PACKAGE}/middleware'`,
        '',
      ].join('\n'),
    })

    expect(offendersOnDisk(root)).toEqual([
      literalOffender(file, 1, '@ai-sdk/openai', '@ai-sdk/*'),
      literalOffender(file, 2, 'ai/test', 'ai'),
      literalOffender(file, 3, `${MODEL_PACKAGE}/middleware`, MODEL_PACKAGE),
    ])
  })

  it('reports an import once, as an import', () => {
    const root = fixtureRoot({ [file]: "import { generateText } from 'ai'\n" })

    expect(offendersOnDisk(root)).toEqual([
      `model-free: ${ROOT_DIR} | ${ROOT_DIR}/${file}:1 | ai | modelFree forbids ai (in the dependency closure of ${ROOT})`,
    ])
  })

  it.each(['mts', 'cts', 'jsx'])('reads a .%s file under src', extension => {
    const moduleFile = `src/mocks/model.${extension}`
    const root = fixtureRoot({ [moduleFile]: "vi.mock('ai')\n" })

    expect(offendersOnDisk(root)).toEqual([literalOffender(moduleFile, 1, 'ai', 'ai')])
  })

  it('reads a root config file', () => {
    const root = fixtureRoot({ 'vitest.config.ts': "const inlined = ['ai']\n" })

    expect(offendersOnDisk(root)).toEqual([literalOffender('vitest.config.ts', 1, 'ai', 'ai')])
  })

  it('accepts a longer string that only mentions a model package', () => {
    const source = [
      "const rule = 'naming a model package (ai, @ai-sdk/*) or calling a model provider'",
      "const names = ['aid', 'ai-button', 'air/ai', 'said', '@ai-sdkit/core']",
      `const other = '${MODEL_PACKAGE}-local'`,
    ].join('\n')

    expect(modelLiteralsInSource(source, 'fixture.ts')).toEqual([])
  })

  it('does not read Markdown or JSON', () => {
    const root = fixtureRoot({
      'AGENTS.md': 'No file names `ai`.\n',
      'package.json': '{ "devDependencies": { "ai": "1.0.0" } }\n',
      'src/notes.md': "vi.mock('ai')\n",
      'src/fixture.json': '{ "module": "ai" }\n',
    })

    expect(offendersOnDisk(root)).toEqual([])
  })
})

describe('the model-free rule on the real tree', () => {
  it('walks ctrl and every package ctrl depends on', () => {
    const closure = modelFreeClosure(AGENT_QA_CTRL_OWNERSHIP_CONTRACT, ARCH_MANIFEST.packages)
    const names = closure.packages.map(pkg => pkg.packageName)

    expect(closure.missing).toEqual([])
    expect(names).toContain(AGENT_QA_CTRL_OWNERSHIP_CONTRACT.packageName)
    expect(names).toContain(SCHEMA_PACKAGE)
    for (const dependency of AGENT_QA_CTRL_INTERNAL_DEPENDENCIES) {
      expect(names).toContain(dependency)
    }
  })

  it("scans ctrl's test files and its other files", () => {
    const files = modelFreeFiles(repoRoot)(AGENT_QA_CTRL_OWNERSHIP_CONTRACT.packageDir).map(
      scannedFile => scannedFile.file,
    )

    expect(files.filter(file => file.includes('/__tests__/')).length).toBeGreaterThan(0)
    expect(files.filter(file => !file.includes('/__tests__/')).length).toBeGreaterThan(0)
  })

  it("reads the packages ctrl's files import", () => {
    const specifiers = modelFreeFiles(repoRoot)(AGENT_QA_CTRL_OWNERSHIP_CONTRACT.packageDir).flatMap(
      scannedFile => scannedFile.specifiers.map(found => found.specifier),
    )

    expect(specifiers).toContain('zod')
    expect(specifiers).toContain(SCHEMA_PACKAGE)
  })

  it('finds no offender in the architecture manifest', () => {
    expect(findModelFreeOffenders(ARCH_MANIFEST.packages, modelFreeFiles(repoRoot))).toEqual([])
  })
})
