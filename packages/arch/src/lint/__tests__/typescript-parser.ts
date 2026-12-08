// The one module that reaches TypeScript's parser. TypeScript 7 exposes it only under paths it
// marks unstable, so a TypeScript upgrade that moves them is one edit here.

import { API } from 'typescript/unstable/sync'
import {
  ModifierFlags,
  NodeFlags,
  SyntaxKind,
  isArrowFunction,
  isAsExpression,
  isCallExpression,
  isElementAccessExpression,
  isFunctionDeclaration,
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
  isSpreadElement,
  isStringLiteral,
  isTemplateExpression,
  isTypeAssertion,
  isVariableStatement,
} from 'typescript/unstable/ast'
import type { Expression, Identifier, Node, SourceFile } from 'typescript/unstable/ast'

import type { ExplicitAnyPlace, ParsedProject } from '../web-no-explicit-any.js'
import type { PageCall, PageCode, PageModule, ParsedPageCalls } from '../web-page-code-owner.js'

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

interface Import {
  specifier: string
  imported: string
}

const IMPORT_DECLARATIONS = new Set<SyntaxKind>([
  SyntaxKind.ImportClause,
  SyntaxKind.ImportSpecifier,
  SyntaxKind.NamespaceImport,
])

function importsOf(source: SourceFile): Map<string, Import> {
  const imports = new Map<string, Import>()
  for (const statement of source.statements) {
    if (!isImportDeclaration(statement) || !isStringLiteral(statement.moduleSpecifier)) continue
    const specifier = statement.moduleSpecifier.text
    const clause = statement.importClause
    if (clause?.name) imports.set(clause.name.text, { specifier, imported: 'default' })
    const bindings = clause?.namedBindings
    if (bindings && isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        const imported = (element.propertyName ?? element.name).text
        imports.set(element.name.text, { specifier, imported })
      }
    } else if (bindings && isNamespaceImport(bindings)) {
      imports.set(bindings.name.text, { specifier, imported: '*' })
    }
  }
  return imports
}

function functionExports(source: SourceFile): string[] {
  const functions: string[] = []
  for (const statement of source.statements) {
    if (isFunctionDeclaration(statement)) {
      const flags = statement.modifierFlags
      if (statement.name && flags & ModifierFlags.Export && !(flags & ModifierFlags.Default)) {
        functions.push(statement.name.text)
      }
    } else if (
      isVariableStatement(statement) &&
      statement.modifierFlags & ModifierFlags.Export &&
      statement.declarationList.flags & NodeFlags.Const
    ) {
      for (const declaration of statement.declarationList.declarations) {
        const value = declaration.initializer && unwrap(declaration.initializer)
        if (!isIdentifier(declaration.name) || !value) continue
        if (isArrowFunction(value) || isFunctionExpression(value)) {
          functions.push(declaration.name.text)
        }
      }
    }
  }
  return functions
}

interface PendingName {
  call: PageCall
  identifier: Identifier
  imports: ReadonlyMap<string, Import>
}

function pageCodeOf(code: Expression): PageCode {
  if (isSpreadElement(code)) return { kind: 'spread' }
  if (isArrowFunction(code) || isFunctionExpression(code)) return { kind: 'inline-function' }
  if (isStringLiteral(code)) return { kind: 'string' }
  if (isNoSubstitutionTemplateLiteral(code) || isTemplateExpression(code)) {
    return { kind: 'template' }
  }
  if (isIdentifier(code)) return { kind: 'name', name: code.text }
  if (isPropertyAccessExpression(code) || isElementAccessExpression(code)) {
    return { kind: 'member-read' }
  }
  return { kind: 'other' }
}

// A name is an import only when it resolves to the file's import at the call: a declaration
// between the call and the top of the file that binds the same name shadows it.
export function parsePageCalls(
  nodeProject: string,
  pageProject: string,
  methods: Readonly<Record<string, number>>,
): ParsedPageCalls {
  const api = new API({})
  try {
    const snapshot = api.updateSnapshot({ openProjects: [nodeProject, pageProject] })
    const pageModules: PageModule[] = []
    const page = snapshot.getProject(pageProject)
    for (const file of page?.rootFiles ?? []) {
      const source = page?.program.getSourceFile(file)
      if (source) pageModules.push({ file, functions: functionExports(source) })
    }
    const project = snapshot.getProject(nodeProject)
    if (!project) return { files: [], calls: [], pageModules }
    const files: string[] = []
    const calls: PageCall[] = []
    const pending: PendingName[] = []
    for (const file of project.rootFiles) {
      const source = project.program.getSourceFile(file)
      if (!source) continue
      files.push(file)
      const imports = importsOf(source)
      const callees = new Set<Node>()
      const lineOf = (node: Node): number =>
        source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
      const visit = (node: Node): void => {
        const callee = isCallExpression(node) ? unwrap(node.expression) : undefined
        if (isCallExpression(node) && callee && isPropertyAccessExpression(callee)) {
          callees.add(callee)
          const method = callee.name.text
          const position = Object.hasOwn(methods, method) ? methods[method] : undefined
          // A spread at or before the code position hides which argument the code is.
          const upTo = position === undefined ? [] : node.arguments.slice(0, position + 1)
          const spread = upTo.find((argument) => isSpreadElement(argument))
          const argument = spread ?? (position === undefined ? undefined : node.arguments[position])
          if (argument) {
            const code = unwrap(argument)
            const line = lineOf(callee.name)
            const call: PageCall = { file, line, method, code: pageCodeOf(code) }
            calls.push(call)
            if (isIdentifier(code)) pending.push({ call, identifier: code, imports })
          }
        } else if (
          isPropertyAccessExpression(node) &&
          Object.hasOwn(methods, node.name.text) &&
          !callees.has(node)
        ) {
          // A method read and not called here is called elsewhere, with what cannot be seen.
          const method = node.name.text
          calls.push({ file, line: lineOf(node.name), method, code: { kind: 'method-read' } })
        }
        node.forEachChild(visit)
      }
      visit(source)
    }
    const symbols =
      pending.length === 0
        ? []
        : project.checker.getSymbolAtLocation(pending.map(({ identifier }) => identifier))
    pending.forEach(({ call, identifier, imports }, index) => {
      const declarations = symbols[index]?.declarations ?? []
      const imported = imports.get(identifier.text)
      if (
        imported &&
        declarations.length > 0 &&
        declarations.every((declaration) => IMPORT_DECLARATIONS.has(declaration.kind))
      ) {
        call.code = { kind: 'name', name: identifier.text, ...imported }
      }
    })
    return { files, calls, pageModules }
  } finally {
    api.close()
  }
}
