import { stripTypeScriptTypes } from 'node:module'
import unicorn from 'eslint-plugin-unicorn'
import * as espree from 'espree'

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

export default [
  { ignores: ['runs/'] },
  {
    files: ['**/*.mjs', '**/*.ts'],
    plugins: { unicorn },
    rules: { 'preserve-caught-error': 'error', 'prefer-object-has-own': 'error', ...rules },
  },
  { files: ['**/*.ts'], languageOptions: { parser } },
]
