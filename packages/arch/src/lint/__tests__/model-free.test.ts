import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  AGENT_QA_CTRL_INTERNAL_DEPENDENCIES,
  AGENT_QA_CTRL_OWNERSHIP_CONTRACT,
  AGENT_QA_CTRL_PACKAGE_CLASSES,
} from '../../../../ctrl/src/ownership-contract.js'
import { ARCH_MANIFEST } from '../../manifest.js'
import type { OwnershipContract, PackageClass } from '../../contract-types.js'
import type { SpecifierHit } from '../extract-specifiers.js'
import { findModelFreeOffenders, modelFreeClosure, modelFreeFiles } from '../model-free.js'
import type { ModelFreeFile } from '../model-free.js'

const testDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(testDir, '..', '..', '..', '..', '..')

// Assembled from parts, as in the other model rules' tests.
const MODEL_PACKAGE = ['@vostride/agent', 'qa', 'model'].join('-')
const SCHEMA_PACKAGE = '@vostride/agent-qa-schema'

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
  return { file, specifiers: specifiers.map((specifier, index) => hit(specifier, file, index + 1)) }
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
        scanned(ROOT_SOURCE, 'zod', SCHEMA_PACKAGE, './tools/keys.js'),
        scanned(ROOT_TEST, 'vitest', '../index.js'),
        scanned(ROOT_CONFIG, 'vitest/config'),
      ],
    ],
    [DEP_DIR, [scanned(DEP_SOURCE, 'zod', '../shared/values.js')]],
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
  it("reports a type-only import of ai in a test file of a package with ctrl's class list", () => {
    const file = `${ROOT_DIR}/src/__tests__/types.test.ts`
    const files = withFile(cleanFiles(), ROOT_DIR, {
      file,
      specifiers: [hit('ai', file, 4)],
    })

    const offenders = findModelFreeOffenders(cleanContracts(), filesFrom(files))
    expect(offenders).toEqual([
      `model-free: ${ROOT_DIR} | ${file}:4 | ai | modelFree forbids ai (in the dependency closure of ${ROOT})`,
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

  it('reports a package in the closure that has no scanned file', () => {
    const files = cleanFiles()
    files.delete(DEEP_DIR)

    expect(findModelFreeOffenders(cleanContracts(), filesFrom(files))).toEqual([
      `model-free: ${DEEP_DIR} has no scanned file`,
    ])
  })

  it('accepts a closure that names only zod, the schema package and relative files', () => {
    expect(findModelFreeOffenders(cleanContracts(), filesFrom(cleanFiles()))).toEqual([])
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

  it('finds no offender in the architecture manifest', () => {
    expect(findModelFreeOffenders(ARCH_MANIFEST.packages, modelFreeFiles(repoRoot))).toEqual([])
  })
})
