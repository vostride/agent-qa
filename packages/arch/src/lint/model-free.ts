import { relative } from 'node:path'

import { PACKAGE_CLASS_RULES } from '../contract-types.js'
import type { OwnershipContract, PackageClass } from '../contract-types.js'
import { compileForbiddenEntry } from './classify-rule.js'
import type { RuleMatcher } from './classify-rule.js'
import { configFilesFor, everySourceFileFor, extractSpecifiers } from './extract-specifiers.js'
import type { SpecifierHit } from './extract-specifiers.js'

export const MODEL_FREE_CLASS = 'modelFree' satisfies PackageClass

export interface ModelFreeFile {
  readonly file: string
  readonly specifiers: readonly SpecifierHit[]
}

export function modelFreeClosure(
  contract: OwnershipContract,
  contracts: readonly OwnershipContract[],
): { readonly packages: readonly OwnershipContract[]; readonly missing: readonly string[] } {
  const byName = new Map(contracts.map(candidate => [candidate.packageName, candidate]))
  const packages: OwnershipContract[] = []
  const missing: string[] = []
  const seen = new Set<string>([contract.packageName])
  const queue: OwnershipContract[] = [contract]

  while (queue.length > 0) {
    const next = queue.shift()!
    packages.push(next)
    for (const dependency of next.internalDependencies) {
      if (seen.has(dependency)) {
        continue
      }
      seen.add(dependency)
      const dependencyContract = byName.get(dependency)
      if (dependencyContract) {
        queue.push(dependencyContract)
      } else {
        missing.push(dependency)
      }
    }
  }

  return { packages, missing }
}

export function findModelFreeOffenders(
  contracts: readonly OwnershipContract[],
  filesFor: (packageDir: string) => readonly ModelFreeFile[],
): string[] {
  const matchers = forbiddenMatchers()
  const known = new Set(contracts.map(contract => contract.packageName))
  const offenders: string[] = []

  for (const carrier of contracts) {
    if (!carrier.packageClasses.includes(MODEL_FREE_CLASS)) {
      continue
    }

    for (const pkg of modelFreeClosure(carrier, contracts).packages) {
      for (const dependency of pkg.internalDependencies) {
        if (!known.has(dependency)) {
          offenders.push(
            `model-free: ${pkg.packageName} depends on ${dependency}, which has no ownership contract in the manifest`,
          )
        }
      }

      const files = filesFor(pkg.packageDir)
      if (files.length === 0) {
        offenders.push(`model-free: ${pkg.packageDir} has no scanned file`)
        continue
      }

      for (const scanned of files) {
        for (const hit of scanned.specifiers) {
          const match = matchers.find(candidate => candidate.matcher(hit))
          if (match) {
            offenders.push(
              `model-free: ${pkg.packageDir} | ${scanned.file}:${hit.line} | ${hit.specifier} | ${MODEL_FREE_CLASS} forbids ${match.entry} (in the dependency closure of ${carrier.packageName})`,
            )
          }
        }
      }
    }
  }

  return [...new Set(offenders)]
}

export function modelFreeFiles(repoRoot: string): (packageDir: string) => ModelFreeFile[] {
  return packageDir =>
    [...everySourceFileFor(packageDir, repoRoot), ...configFilesFor(packageDir, repoRoot)].map(
      absFile => ({
        file: repoPath(repoRoot, absFile),
        specifiers: extractSpecifiers(absFile).map(hit => ({
          ...hit,
          file: repoPath(repoRoot, hit.file),
        })),
      }),
    )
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
