// The one module that reaches TypeScript's parser. TypeScript 7 exposes it only under paths it
// marks unstable, so a TypeScript upgrade that moves them is one edit here.

import { API } from 'typescript/unstable/sync'
import { SyntaxKind } from 'typescript/unstable/ast'
import type { Node } from 'typescript/unstable/ast'

import type { ExplicitAnyPlace, ParsedProject } from '../web-no-explicit-any.js'

export function parseProject(tsconfigPath: string): ParsedProject {
  const api = new API({})
  try {
    const project = api.updateSnapshot({ openProject: tsconfigPath }).getProject(tsconfigPath)
    if (!project) return { files: [], explicitAny: [] }
    const files: string[] = []
    const explicitAny: ExplicitAnyPlace[] = []
    for (const file of project.rootFiles) {
      const source = project.program.getSourceFile(file)
      if (!source) continue
      files.push(file)
      const visit = (node: Node): void => {
        if (node.kind === SyntaxKind.AnyKeyword) {
          const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
          explicitAny.push({ file, line: line + 1 })
        }
        node.forEachChild(visit)
      }
      visit(source)
    }
    return { files, explicitAny }
  } finally {
    api.close()
  }
}
