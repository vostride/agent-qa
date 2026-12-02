import { existsSync, globSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import { PACKAGE_CLASS_RULES } from '../contract-types.js'
import type { OwnershipContract, PackageClass } from '../contract-types.js'
import { AGENT_QA_ARCH_OWNERSHIP_CONTRACT } from '../ownership-contract.js'
import { compileForbiddenEntry } from './classify-rule.js'
import type { RuleMatcher } from './classify-rule.js'
import { classifySpecifier, configFilesFor, specifiersInSource } from './extract-specifiers.js'
import type { SpecifierHit } from './extract-specifiers.js'

export const MODEL_FREE_CLASS = 'modelFree' satisfies PackageClass

export interface ModelFreeFile {
  readonly file: string
  readonly specifiers: readonly SpecifierHit[]
  readonly literals: readonly SpecifierHit[]
}

const MODEL_LITERAL_RE = new RegExp(
  `(['"\`])(${PACKAGE_CLASS_RULES[MODEL_FREE_CLASS].forbidden.map(literalPattern).join('|')})\\1`,
  'g',
)

// Finds a model package named in any quoted string, whatever the syntax around it.
export function modelLiteralsInSource(source: string, file: string): SpecifierHit[] {
  return source.split('\n').flatMap((text, index) =>
    [...text.matchAll(MODEL_LITERAL_RE)].map(match => ({
      specifier: match[2]!,
      file,
      line: index + 1,
    })),
  )
}

export interface MissingContract {
  readonly dependent: string
  readonly dependency: string
}

export function modelFreeClosure(
  contract: OwnershipContract,
  contracts: readonly OwnershipContract[],
): {
  readonly packages: readonly OwnershipContract[]
  readonly missing: readonly MissingContract[]
} {
  const byName = new Map(contracts.map(candidate => [candidate.packageName, candidate]))
  const packages: OwnershipContract[] = []
  const missing: MissingContract[] = []
  const seen = new Set<string>([contract.packageName])
  const queue: OwnershipContract[] = [contract]

  while (queue.length > 0) {
    const next = queue.shift()!
    packages.push(next)
    for (const dependency of next.internalDependencies) {
      const dependencyContract = byName.get(dependency)
      if (!dependencyContract) {
        missing.push({ dependent: next.packageName, dependency })
        continue
      }
      if (seen.has(dependency)) {
        continue
      }
      seen.add(dependency)
      queue.push(dependencyContract)
    }
  }

  return { packages, missing }
}

export function findModelFreeOffenders(
  contracts: readonly OwnershipContract[],
  filesFor: (packageDir: string) => readonly ModelFreeFile[],
): string[] {
  const matchers = forbiddenMatchers()
  const offenders: string[] = []

  for (const carrier of contracts) {
    if (!carrier.packageClasses.includes(MODEL_FREE_CLASS)) {
      continue
    }

    const closure = modelFreeClosure(carrier, contracts)
    const walked = new Set([
      ...closure.packages.map(pkg => pkg.packageName),
      ...closure.missing.map(({ dependency }) => dependency),
      // Every package's ownership contract imports its types from arch.
      AGENT_QA_ARCH_OWNERSHIP_CONTRACT.packageName,
    ])

    for (const { dependent, dependency } of closure.missing) {
      offenders.push(
        `model-free: ${dependent} depends on ${dependency}, which has no ownership contract in the manifest`,
      )
    }

    for (const pkg of closure.packages) {
      const files = filesFor(pkg.packageDir)
      if (files.length === 0) {
        offenders.push(`model-free: ${pkg.packageDir} has no scanned file`)
        continue
      }

      for (const scanned of files) {
        const at = (hit: SpecifierHit) =>
          `model-free: ${pkg.packageDir} | ${scanned.file}:${hit.line}`
        const forbids = (hit: SpecifierHit) => {
          const match = matchers.find(candidate => candidate.matcher(hit))
          return match
            ? `${MODEL_FREE_CLASS} forbids ${match.entry} (in the dependency closure of ${carrier.packageName})`
            : undefined
        }

        for (const hit of scanned.specifiers) {
          const forbidden = forbids(hit)
          const parsed = classifySpecifier(hit.specifier)
          if (forbidden) {
            offenders.push(`${at(hit)} | ${hit.specifier} | ${forbidden}`)
          } else if (parsed.kind === 'internal' && !walked.has(parsed.pkgName)) {
            offenders.push(
              `${at(hit)} | ${hit.specifier} | not in the dependency closure of ${carrier.packageName}`,
            )
          }
        }
        for (const hit of scanned.literals) {
          const forbidden = forbids(hit)
          if (forbidden) {
            offenders.push(`${at(hit)} | string literal ${hit.specifier} | ${forbidden}`)
          }
        }
      }
    }
  }

  return [...new Set(offenders)]
}

export function modelFreeFiles(repoRoot: string): (packageDir: string) => ModelFreeFile[] {
  return packageDir =>
    [...codeFilesFor(packageDir, repoRoot), ...configFilesFor(packageDir, repoRoot)].map(absFile =>
      scanFile(repoPath(repoRoot, absFile), readFileSync(absFile, 'utf8')),
    )
}

function scanFile(file: string, source: string): ModelFreeFile {
  const specifiers = specifiersInSource(source, file)
  const imported = new Set(specifiers.map(hit => `${hit.line}:${hit.specifier}`))
  const literals = modelLiteralsInSource(source, file).filter(
    hit => !imported.has(`${hit.line}:${hit.specifier}`),
  )
  return { file, specifiers, literals }
}

function codeFilesFor(packageDir: string, repoRoot: string): string[] {
  const packageRoot = join(repoRoot, packageDir)
  if (!existsSync(join(packageRoot, 'src'))) {
    return []
  }

  return globSync('src/**/*.{ts,tsx,mts,cts,css,mjs,cjs,js,jsx}', { cwd: packageRoot })
    .sort()
    .map(file => join(packageRoot, file))
}

function literalPattern(entry: string): string {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  return entry.endsWith('/*')
    ? `${escape(entry.slice(0, -1))}[^'"\`]*`
    : `${escape(entry)}(?:/[^'"\`]*)?`
}

function forbiddenMatchers(): { entry: string; matcher: RuleMatcher }[] {
  return PACKAGE_CLASS_RULES[MODEL_FREE_CLASS].forbidden.flatMap(entry => {
    const matcher = compileForbiddenEntry(entry)
    return matcher ? [{ entry, matcher }] : []
  })
}

function repoPath(repoRoot: string, absFile: string): string {
  return relative(repoRoot, absFile).replaceAll('\\', '/')
}
