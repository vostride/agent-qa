// The web package's sources outside tests hold no explicit `any`: no cast to it and no annotation
// of it, in the Node-side program and the page-side program alike. The rule reads syntax, so `any`
// in a comment, a string, a regular expression or a longer name is not one. The parser is handed
// in: this package declares no external dependency, so its sources import no compiler.

import { join, relative } from 'node:path'

const WEB_NO_EXPLICIT_ANY_PROJECTS = [
  'packages/web/tsconfig.json',
  'packages/web/src/page/tsconfig.json',
]

const WEB_SOURCES = 'packages/web/src/'

const RULE = 'web-no-explicit-any'

export interface ExplicitAnyPlace {
  file: string
  line: number
}

export interface ParsedProject {
  files: string[]
  explicitAny: ExplicitAnyPlace[]
}

export type ProjectParser = (tsconfigPath: string) => ParsedProject

export interface WebExplicitAnyScan {
  files: string[]
  places: ExplicitAnyPlace[]
}

function isWebSource(file: string): boolean {
  return file.startsWith(WEB_SOURCES) && !file.split('/').includes('__tests__')
}

export function webExplicitAnyScan(repoRoot: string, parse: ProjectParser): WebExplicitAnyScan {
  const repoPath = (file: string): string => relative(repoRoot, file).replaceAll('\\', '/')
  const files = new Set<string>()
  const places: ExplicitAnyPlace[] = []
  for (const project of WEB_NO_EXPLICIT_ANY_PROJECTS) {
    const parsed = parse(join(repoRoot, project))
    for (const file of parsed.files.map(repoPath)) {
      if (isWebSource(file)) files.add(file)
    }
    for (const place of parsed.explicitAny) {
      const file = repoPath(place.file)
      if (isWebSource(file)) places.push({ file, line: place.line })
    }
  }
  places.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
  return { files: [...files].sort(), places }
}

export function findWebExplicitAnyOffenders(scan: WebExplicitAnyScan): string[] {
  if (scan.files.length === 0) {
    return [`${RULE}: no source file of packages/web was read, so the rule checked nothing`]
  }
  return scan.places.map(
    (place) =>
      `${RULE}: ${place.file}:${place.line} has an explicit any;` +
      ' packages/web/src has none outside tests',
  )
}
