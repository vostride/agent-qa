import { isBuiltin, stripTypeScriptTypes } from 'node:module'
import { dirname, join, relative } from 'node:path'
import unicorn from 'eslint-plugin-unicorn'
import * as espree from 'espree'
import { isCallExpression } from 'typescript/ast'
import { API } from 'typescript/sync'

// Every Node from 24 on has these
const always = [
  'no-array-reduce', 'no-array-reverse', 'no-array-sort', 'prefer-abort-signal-any', 'prefer-abort-signal-timeout', 'prefer-array-find',
  'prefer-array-flat', 'prefer-array-flat-map', 'prefer-array-from-async', 'prefer-array-last-methods', 'prefer-at', 'prefer-await',
  'prefer-class-fields', 'prefer-dispose', 'prefer-error-is-error', 'prefer-global-this', 'prefer-group-by', 'prefer-import-meta-properties',
  'prefer-iterator-helpers', 'prefer-iterator-to-array', 'prefer-iterator-to-array-at-end', 'prefer-module', 'prefer-node-protocol',
  'prefer-object-from-entries', 'prefer-optional-catch-binding', 'prefer-private-class-fields', 'prefer-promise-static-methods',
  'prefer-promise-try', 'prefer-promise-with-resolvers', 'prefer-regexp-escape', 'prefer-response-static-json', 'prefer-set-has',
  'prefer-set-methods', 'prefer-string-match-all', 'prefer-string-pad-start-end', 'prefer-string-replace-all', 'prefer-string-slice',
  'prefer-string-starts-ends-with', 'prefer-string-trim-start-end', 'prefer-structured-clone', 'prefer-top-level-await', 'prefer-url-can-parse',
]
// Node 26. A package that promises an older one leaves these out
const node26 = [
  'prefer-get-or-insert-computed', 'prefer-iterator-concat', 'prefer-temporal', 'prefer-temporal-conversion', 'prefer-uint8array-base64', 'prefer-uint8array-hex',
]
const page = [
  'prefer-classlist-toggle', 'prefer-dom-node-append', 'prefer-dom-node-remove', 'prefer-dom-node-replace-children', 'prefer-keyboard-event-key',
  'prefer-modern-dom-apis', 'prefer-observer-apis', 'prefer-query-selector', 'prefer-toggle-attribute',
]

const rules = Object.fromEntries([...always, ...node26, ...page].map((name) => [`unicorn/${name}`, 'error']))

// typescript-eslint can't read TypeScript 7 yet. Never use --fix with this: the rules don't see the types and would cut them out
const parser = { parseForESLint: (code, options) => ({ ast: espree.parse(stripTypeScriptTypes(code), options) }) }

const dependencies = {
  answers: ['@vostride/protocol'],
  engine: ['@vostride/protocol', '@axe-core/playwright', 'playwright-core'],
  protocol: ['zod'],
  runner: ['@vostride/answers', '@vostride/protocol', 'esbuild', 'yaml'],
  session: ['@vostride/protocol', '@modelcontextprotocol/node', '@modelcontextprotocol/server', 'zod'],
  worker: ['@vostride/engine', '@vostride/protocol', 'csv-parse'],
}

const time = 'packages/runner/src/clock.ts'
const talk = 'packages/protocol/src/talk.ts'
const pageFolder = 'packages/engine/src/page/'
const clock = 'Read the time in runner/src/clock.ts and pass it in.'
const output = 'Return the result or send it through the protocol. Direct console output can interrupt messages on stdout.'
const pure = 'Pass the data in. Comparisons and protocol data must work without a clock, I/O or Node.'
const inBrowser = 'Page code runs in the browser without Node.'

function importProblem(file, source) {
  const [folder, name] = file.split('/')
  const pkg = folder === 'packages' ? name : undefined
  const test = /\.test\.[^.]+$/.test(file)
  const extension = file.startsWith('packages/runner/extensions/') || folder === 'examples'
  if (source.startsWith('./') || source.startsWith('../')) {
    const target = join(dirname(file), source)
    if (extension && !target.startsWith(folder === 'examples' ? 'examples/' : 'packages/runner/extensions/')) {
      return 'Keep the helpers of an extension in its own folder.'
    }
    const near = target.startsWith(`packages/${pkg}/src/`) || (test && target.startsWith('tests/'))
    if (pkg && !near && !extension) return 'Import other packages by name, such as @vostride/protocol/base.'
    if (!/\.(ts|json)$/.test(source)) return 'Include the .ts extension of the source file. Node runs it directly.'
    if (pkg === 'protocol' && !test && target === talk) return pure
    return
  }
  if (extension) {
    if (isBuiltin(source) || source === '@vostride/sdk') return
    return 'An extension uses Node and the types of @vostride/sdk.'
  }
  if (!pkg || source === '@vostride/sdk' && pkg === 'runner') return
  if (isBuiltin(source)) {
    if (file === talk && /^node:(stream|events|string_decoder)(\/|$)/.test(source)) return
    if (pkg === 'answers' || (pkg === 'protocol' && !test)) return `${pkg} cannot import ${source}. ${pure}`
    if (file.startsWith(pageFolder) && !test) return inBrowser
    if (['engine', 'session', 'worker'].includes(pkg) && source === 'node:console') return output
    if (file !== time && source === 'node:perf_hooks') return clock
    return
  }
  if (source.startsWith('@vostride/')) {
    if (!/^@vostride\/[\w-]+(?:\/[\w-]+)+$/.test(source)) return 'Use the exported subpath without an extension, such as @vostride/protocol/base.'
    if (pkg === 'runner' && /^@vostride\/(worker|session)\//.test(source)) return 'Use import.meta.resolve for the child entry point and start it in a separate process.'
    if (pkg === 'answers' && source === '@vostride/protocol/talk') return pure
  }
  const allowed = [...(dependencies[pkg] ?? [])]
  if (file.startsWith('packages/runner/src/connections/')) allowed.push('@modelcontextprotocol/client', 'ajv')
  if (test) allowed.push('vitest')
  if (test && pkg === 'session') allowed.push('@modelcontextprotocol/client')
  if (!allowed.some((dep) => source === dep || source.startsWith(`${dep}/`))) {
    return `${pkg} cannot import ${source}. Its dependencies are ${allowed.join(', ')}.`
  }
}

// Check only what is known here. A variable or spread can supply attributes at runtime.
function missingJsonType(entries, name = 'type') {
  if (entries.some(({ type, computed }) => type === 'SpreadElement' || computed)) return false
  const value = entries.find(({ key }) => (key.name ?? key.value) === name)?.value
  if (!value) return true
  if (name === 'with') return value.type === 'ObjectExpression' && missingJsonType(value.properties)
  return value.type === 'Literal' && value.value !== 'json'
}

// Read the original imports, including type-only imports and re-exports that Node strips away.
const typescript = new API()
function imports(context) {
  const file = relative(import.meta.dirname, context.filename)
  const { sourceCode } = context
  return {
    Program() {
      using parsed = typescript.createSourceFile(context.filename, sourceCode.text)
      for (const specifier of parsed.sourceFile.imports) {
        if (isCallExpression(specifier.parent)) continue
        const message = importProblem(file, specifier.text)
        if (message) context.report({ loc: sourceCode.getLocFromIndex(specifier.getStart()), message })
      }
    },
    'ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration'({ source, attributes }) {
      if (source?.value.endsWith('.json') && missingJsonType(attributes)) {
        context.report({ node: source, message: "Import JSON with { type: 'json' } after the file name." })
      }
    },
    ImportExpression({ source, options }) {
      const name = source.type === 'TemplateLiteral' && !source.expressions.length ? source.quasis[0].value.cooked : source.value
      const message = typeof name === 'string' ? importProblem(file, name) : 'Use a string literal so the package dependency can be checked.'
      if (message) context.report({ node: source, message })
      else if (name.endsWith('.json') && (!options || (options.type === 'ObjectExpression' && missingJsonType(options.properties, 'with')))) {
        context.report({ node: source, message: "Pass { with: { type: 'json' } } as the second argument to import()." })
      }
    },
  }
}

// A child hands stdout to the transport. Only the transport writes messages to it.
function stdout(context) {
  const { sourceCode } = context
  function member(object) {
    const access = object.parent
    if (access.object === object) return access.computed ? access.property.value : access.property.name
  }
  function checkStream(stream) {
    if (['write', 'end'].includes(member(stream))) context.report({ node: stream.parent, message: output })
  }
  function checkBindings(node, check) {
    for (const variable of sourceCode.getDeclaredVariables(node)) {
      if (node.id?.type === 'ObjectPattern' && variable.identifiers[0].parent.key?.name !== 'stdout') continue
      for (const { identifier } of variable.references) check(identifier)
    }
  }
  function checkProcess(object) {
    const access = object.parent
    if (access.type === 'VariableDeclarator' && access.id.type === 'ObjectPattern') checkBindings(access, checkStream)
    if (member(object) !== 'stdout') return
    checkStream(access)
    const binding = access.parent
    if (binding.type === 'VariableDeclarator' && binding.id.type === 'Identifier') checkBindings(binding, checkStream)
  }
  return {
    'Identifier[name="process"]'(node) {
      if (sourceCode.isGlobalReference(node)) checkProcess(node)
    },
    'ImportDeclaration[source.value="node:process"]'({ specifiers }) {
      for (const specifier of specifiers) {
        if (specifier.type !== 'ImportSpecifier') checkBindings(specifier, checkProcess)
        else if (specifier.imported.name === 'stdout') checkBindings(specifier, checkStream)
      }
    },
  }
}

const browser = 'Use browser globals only in engine/src/page/.'
const pageGlobals = ['window', 'document', 'navigator', 'location', 'localStorage', 'sessionStorage', 'history']
// Give common page globals a more useful message than "is not defined".
const knownGlobals = Object.fromEntries([...Object.getOwnPropertyNames(globalThis), ...pageGlobals].map((name) => [name, 'readonly']))
const nodeOnly = ['process', 'Buffer', 'global', 'setImmediate', 'clearImmediate']
const io = [...nodeOnly, 'console', 'fetch', 'WebSocket', 'crypto', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval']

function restrict(...groups) {
  const globals = groups.flatMap(([names, message]) => names.map((name) => ({ name, message })))
  return ['error', { globals, checkGlobalObject: true }]
}

const outsidePage = [pageGlobals, browser]
const outsideClock = [['Date', 'performance'], clock]
const clockSyntax = [
  { selector: 'MemberExpression[object.object.name="globalThis"][object.property.name="Temporal"][property.name="Now"]', message: clock },
  { selector: 'ImportDeclaration[source.value="node:process"] > ImportSpecifier[imported.name=/^(hrtime|uptime)$/]', message: clock },
]
const onPage = [`${pageFolder}**`, `!${pageFolder}**/*.test.*`]
const source = ['**/*.{js,mjs,ts}']

export default [
  { ignores: ['**/runs/', '**/coverage/', '**/dist/', '**/build/'] },
  {
    files: source,
    plugins: { unicorn, workspace: { rules: { imports: { create: imports }, stdout: { create: stdout } } } },
    rules: { 'preserve-caught-error': 'error', 'prefer-object-has-own': 'error', 'workspace/imports': 'error', ...rules },
  },
  { files: ['**/*.ts'], languageOptions: { parser } },
  {
    files: source, ignores: onPage,
    languageOptions: { globals: knownGlobals },
    rules: { 'no-undef': ['error', { typeof: true }], 'no-restricted-globals': restrict(outsidePage) },
  },
  {
    files: ['packages/*/src/**'], ignores: [time],
    rules: {
      'no-restricted-globals': restrict(outsidePage, outsideClock),
      'no-restricted-syntax': ['error', ...clockSyntax],
      'no-restricted-properties': ['error',
        { object: 'Temporal', property: 'Now', message: clock },
        { object: 'process', property: 'hrtime', message: clock },
        { object: 'process', property: 'uptime', message: clock },
      ],
    },
  },
  {
    files: ['packages/{answers,protocol}/src/**'], ignores: [talk, 'packages/protocol/src/**/*.test.*'],
    rules: {
      'no-restricted-globals': restrict(outsidePage, outsideClock, [io, pure]),
      'no-restricted-syntax': ['error', ...clockSyntax, { selector: 'MemberExpression[object.name="AbortSignal"][property.name="timeout"]', message: pure }],
    },
  },
  {
    files: [talk],
    rules: {
      'workspace/stdout': 'error',
      'no-console': ['error', { allow: ['error'] }],
      'no-restricted-syntax': ['error', ...clockSyntax,
        { selector: 'MemberExpression[object.object.name="globalThis"][object.property.name="console"][property.name!="error"]', message: output },
      ],
    },
  },
  {
    // Engine code runs in the worker process
    files: ['packages/{engine,session,worker}/src/**'],
    rules: {
      'workspace/stdout': 'error',
      'no-restricted-globals': restrict(outsidePage, outsideClock, [['console'], output]),
    },
  },
  {
    files: [`${pageFolder}**`], ignores: ['**/*.test.*'],
    rules: { 'no-restricted-globals': restrict(outsideClock, [nodeOnly, inBrowser]) },
  },
]
