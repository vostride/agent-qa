// The one module that reaches TypeScript's parser. TypeScript 7 exposes it only under paths it
// marks unstable, so a TypeScript upgrade that moves them is one edit here.

import { API } from 'typescript/unstable/sync'
import {
  SyntaxKind,
  isArrowFunction,
  isAsExpression,
  isCallExpression,
  isElementAccessExpression,
  isFunctionExpression,
  isIdentifier,
  isImportDeclaration,
  isNamedImports,
  isNamespaceImport,
  isNoSubstitutionTemplateLiteral,
  isNonNullExpression,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isSatisfiesExpression,
  isStringLiteral,
  isTemplateExpression,
  isTypeAssertion,
} from 'typescript/unstable/ast'
import type { Expression, Node } from 'typescript/unstable/ast'

import type { ExplicitAnyPlace, ParsedProject } from '../web-no-explicit-any.js'
import type { PageCall, PageCode, ParsedPageCalls } from '../web-page-code-owner.js'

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

function unwrap(node: Expression): Expression {
  let inner = node
  while (
    isParenthesizedExpression(inner) ||
    isAsExpression(inner) ||
    isTypeAssertion(inner) ||
    isSatisfiesExpression(inner) ||
    isNonNullExpression(inner)
  ) {
    inner = inner.expression
  }
  return inner
}

function pageCodeOf(node: Expression, imports: ReadonlyMap<string, string>): PageCode {
  const code = unwrap(node)
  if (isArrowFunction(code) || isFunctionExpression(code)) return { kind: 'inline-function' }
  if (isStringLiteral(code)) return { kind: 'string' }
  if (isNoSubstitutionTemplateLiteral(code) || isTemplateExpression(code)) {
    return { kind: 'template' }
  }
  if (isIdentifier(code)) {
    const specifier = imports.get(code.text)
    return specifier === undefined
      ? { kind: 'name', name: code.text }
      : { kind: 'name', name: code.text, specifier }
  }
  if (isPropertyAccessExpression(code) || isElementAccessExpression(code)) {
    return { kind: 'member-read' }
  }
  return { kind: 'other' }
}

export function parsePageCalls(
  tsconfigPath: string,
  methods: Readonly<Record<string, number>>,
): ParsedPageCalls {
  const api = new API({})
  try {
    const project = api.updateSnapshot({ openProject: tsconfigPath }).getProject(tsconfigPath)
    if (!project) return { files: [], calls: [] }
    const files: string[] = []
    const calls: PageCall[] = []
    for (const file of project.rootFiles) {
      const source = project.program.getSourceFile(file)
      if (!source) continue
      files.push(file)
      const imports = new Map<string, string>()
      source.forEachChild((node) => {
        if (!isImportDeclaration(node) || !isStringLiteral(node.moduleSpecifier)) return
        const specifier = node.moduleSpecifier.text
        const clause = node.importClause
        if (clause?.name) imports.set(clause.name.text, specifier)
        const bindings = clause?.namedBindings
        if (bindings && isNamedImports(bindings)) {
          for (const element of bindings.elements) imports.set(element.name.text, specifier)
        } else if (bindings && isNamespaceImport(bindings)) {
          imports.set(bindings.name.text, specifier)
        }
      })
      const visit = (node: Node): void => {
        if (isCallExpression(node) && isPropertyAccessExpression(node.expression)) {
          const method = node.expression.name.text
          const position = Object.hasOwn(methods, method) ? methods[method] : undefined
          const argument = position === undefined ? undefined : node.arguments[position]
          if (argument) {
            const start = node.expression.name.getStart(source)
            const { line } = source.getLineAndCharacterOfPosition(start)
            calls.push({ file, line: line + 1, method, code: pageCodeOf(argument, imports) })
          }
        }
        node.forEachChild(visit)
      }
      visit(source)
    }
    return { files, calls }
  } finally {
    api.close()
  }
}
