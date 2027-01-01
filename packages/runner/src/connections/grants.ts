import { hash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { explain, type Answer } from '@vostride/protocol/base'
import { Name } from '@vostride/protocol/extension'
import {
  grantForm, orderedJson, wholeValue, type Approved, type Connections, type Definition, type Fields, type Grant, type ToolRead,
} from '@vostride/protocol/grants'
import { object } from '../extensions/packages/manifest.ts'
import type { Access } from './access.ts'
import { fitting, quoted, type Results, type Sent } from './requests.ts'
import { change, settings } from './settings.ts'

type Use = 'read' | 'reconcile' | 'report'
type Given = Record<string, unknown>

// What is about to be done with a grant that was selected earlier. `definition` is the tool as its server lists it right now.
export type Operation = { revision: string } & (
  | { use: 'read'; definition?: Definition; arguments?: Given }
  | { use: 'reconcile'; definition?: Definition; destination: string; results: Results }
  | {
    use: 'report'; destination: string; action: 'open' | 'close' | 'reply' | 'summary'; verdict: Answer
    // The one-run instruction of whoever started the check, or a quotation from a skill of the old build. Nothing else can ask.
    instruction: { from: 'invocation' } | { from: 'before'; file: string; words: string }
    results: Results
    definition?: Definition // for a connected tool
    request?: Sent // for an extension, once it sends something
  }
)
// `connected` is the id of the connection with exactly this address and key. Of `requests`, the approved ones that fit
// what an extension sends, whoever sends it has to reserve one.
export type Authorized = Approved & { connected?: string; arguments?: Given; requests?: number[] }

const schemas = new Set([
  'additionalItems', 'additionalProperties', 'allOf', 'anyOf', 'contains', 'contentSchema', 'else', 'if', 'items', 'not', 'oneOf',
  'prefixItems', 'propertyNames', 'then', 'unevaluatedItems', 'unevaluatedProperties',
])
const schemasByName = new Set(['$defs', 'definitions', 'dependencies', 'dependentSchemas', 'patternProperties', 'properties'])

// A schema without its wording. A field may well be called “title” or “description”, and it stays.
function shape(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(shape)
  if (!object(schema)) return schema
  return Object.fromEntries(Object.entries(schema)
    .filter(([word, value]) => word !== 'examples' && !((word === 'title' || word === 'description') && typeof value === 'string'))
    .map(([word, value]) => {
      if (schemas.has(word)) return [word, shape(value)]
      if (schemasByName.has(word) && object(value)) return [word, Object.fromEntries(Object.entries(value).map(([name, part]) => [name, shape(part)]))]
      return [word, value]
    }))
}

// The fingerprint of what somebody approves. New wording of a tool needs no new approval, and everything else does.
export function review({ name, annotations = {}, inputSchema, outputSchema }: Definition) {
  const { title, ...effects } = annotations
  return hash('sha256', orderedJson([name, effects, shape(inputSchema), shape(outputSchema)]))
}

type Called = Exclude<Grant, { uri: string } | { extension: string }>

const useOf = (grant: Grant): Use => grant.purpose === 'report' ? 'report' : 'use' in grant ? 'reconcile' : 'read'
const uses = { read: 'reading', reconcile: 'looking up receipts', report: 'reporting' }

function toolProblem(grant: Called, definition?: Definition) {
  const tool = `${quoted(grant.tool)} of “${grant.connection}”`
  if (definition?.name !== grant.tool) return `There is no ${tool}. Inspect the connection and approve what took its place.`
  if (review(definition) !== grant.review) return `${tool} is not the tool that was reviewed. Inspect it again and approve it with its new fingerprint.`
}

// Say at once what would otherwise only fail once a report is due.
function bindingProblem(grant: Called, { inputSchema, annotations = {} }: Definition) {
  const tool = quoted(grant.tool)
  const { readOnlyHint, destructiveHint } = annotations
  if (grant.purpose === 'read' && (readOnlyHint === false || (destructiveHint === true && readOnlyHint !== true))) {
    return `${tool} says itself that it changes something, so nobody can approve it for reading.`
  }
  const { fixed, choices, pattern, fields } = { choices: {}, pattern: {}, fields: {}, ...grant }
  const names = Object.keys({ ...fixed, ...choices, ...pattern, ...fields })
  const { properties = {}, required = [], ...rest } = inputSchema
  // With any of these only the server can tell which names it takes.
  const open = ['$ref', 'additionalProperties', 'allOf', 'anyOf', 'oneOf', 'patternProperties'].some(word => rest[word])
  const wrong = names.find(name => !open && !Object.hasOwn(Object(properties), name))
  if (wrong !== undefined) return `${tool} has no argument ${quoted(wrong)}.`
  const missing = [required].flat().find(name => !names.includes(String(name)))
  if (missing !== undefined) return `${tool} needs the argument ${quoted(String(missing))}. Say in the grant what it may be.`
}

type Reviewed = {
  connected?: string // the id of the connection whose tools were inspected
  definition?: Definition
  history?: string // the delivery record of this project, for everything that has to do with reports
}

// Somebody has seen exactly this and approves it. It takes the place of a grant with the same id.
export async function allow(project: string, id: string, input: unknown, { connected, definition, history }: Reviewed) {
  const name = Name.safeParse(id)
  const { data: grant, error } = grantForm(input).safeParse(input)
  if (!name.success || !grant) throw new Error(explain(name.error ?? error!))
  const approved: Approved = { id, revision: crypto.randomUUID(), grant }
  if (useOf(grant) !== 'read') {
    if (!history) throw new Error('Set up the delivery record of this project first. Without it nobody can tell what was already sent.')
    approved.history = history
  }
  if ('tool' in grant) {
    const problem = toolProblem(grant, definition) ?? bindingProblem(grant, definition!)
    if (problem) throw new Error(problem)
    approved.definition = definition
  }
  await change(project, settings => {
    if ('connection' in grant && (!connected || connectionOf(settings, grant) !== connected)) {
      throw new Error(`The connection “${grant.connection}” is not the one that was inspected. Inspect it again.`)
    }
    settings.grants = [...settings.grants.filter(other => other.id !== id), approved]
  })
  return approved
}

export async function revoke(project: string, id: string) {
  await change(project, settings => {
    const kept = settings.grants.filter(grant => grant.id !== id)
    if (kept.length === settings.grants.length) throw new Error(`This project has no grant ${quoted(id)}.`)
    settings.grants = kept
  })
}

const connectionOf = ({ connections }: Connections[number], grant: Grant) =>
  'connection' in grant ? connections.find(({ name }) => name === grant.connection)?.id : undefined

function buildProblem({ base, head, outside }: Access, { scope }: Grant) {
  if (scope) {
    if ([base.commit, base.hash].includes(scope.base) && [head.commit, head.hash].includes(scope.head)) return
    return 'It was approved for two other builds.'
  }
  if (!outside) return
  const [old, changed] = [base, head].map(({ commit, hash }) => commit ?? hash)
  return outside + (old && changed ? ` To approve exactly these two builds, add "scope": {"base": "${old}", "head": "${changed}"} to the grant.` : '')
}

// What may be used for this check at all. Each use needs `authorize` again right before it.
export async function usable(access: Access, use: Use): Promise<Authorized[]> {
  const saved = await settings(access.project)
  return saved.grants.filter(({ grant }) => useOf(grant) === use && !buildProblem(access, grant))
    .map(approved => ({ ...approved, connected: connectionOf(saved, approved.grant) }))
    .filter(({ grant, connected }) => connected || !('connection' in grant))
}

// The arguments of a read, or what is wrong with them
function selection({ fixed = {}, choices = {}, pattern = {} }: Partial<ToolRead>, given: Given): Given | string {
  for (const [name, value] of Object.entries(given)) {
    const argument = quoted(name)
    if (Object.hasOwn(fixed, name)) {
      if (!isDeepStrictEqual(value, fixed[name])) return `${argument} is fixed. Leave it out.`
    } else if (Object.hasOwn(choices, name)) {
      if (!choices[name]!.some(choice => isDeepStrictEqual(value, choice))) return `${argument} has to be one of the approved choices.`
    } else if (Object.hasOwn(pattern, name)) {
      // Whatever the pattern allows, a sentence could ask the server for anything.
      const fits = (typeof value === 'string' || Number.isSafeInteger(value)) && /^\S{1,200}$/.test(String(value)) &&
        wholeValue(pattern[name]!).test(String(value))
      if (!fits) return `${argument} has to be an identifier of the approved form.`
    } else return `${argument} was not approved.`
  }
  const missing = Object.keys({ ...choices, ...pattern }).find(name => !Object.hasOwn(given, name))
  return missing === undefined ? { ...fixed, ...given } : `Say which ${quoted(missing)} you mean.`
}

// The arguments of a report or of a lookup for its receipt
function bind({ fixed = {}, fields = {} }: { fixed?: Given; fields?: Fields }, results: Results): Given | string {
  const bound = { ...fixed }
  for (const [name, wanted] of Object.entries(fields)) {
    const all = [wanted].flat()
    const missing = all.find(result => results[result] === undefined)
    if (missing) return `This report has no ${missing}, which ${quoted(name)} needs.`
    bound[name] = all.length === 1 ? results[all[0]!] : all.map(result => {
      const value = results[result]
      return typeof value === 'string' ? value : JSON.stringify(value)
    }).join('\n\n')
  }
  return bound
}

function reportProblem(access: Access, { action, when = {}, instruction }: Extract<Grant, { purpose: 'report' }>, asked: Extract<Operation, { use: 'report' }>) {
  if (asked.action !== action) return `It is approved for the action “${action}” and not for “${asked.action}”.`
  if (when.branch !== undefined && when.branch !== access.head.branch) return `It holds only for the branch ${quoted(when.branch)}.`
  if (when.verdict !== undefined && when.verdict !== asked.verdict) return `It holds only for the verdict “${when.verdict}”.`
  if (asked.instruction.from === 'invocation') return access.report ? undefined : 'Whoever started this check did not ask for a report.'
  const { from, file, words } = asked.instruction
  if (from !== 'before' || !instruction || file !== instruction.file) return 'It is not approved for this instruction.'
  if (instruction.words !== undefined && instruction.words !== words) return 'The skill does not ask for it in the approved words.'
}

// One use, right before it happens. All of it is read anew, so what was withdrawn or replaced meanwhile is refused.
export async function authorize(access: Access, id: string, operation: Operation): Promise<Authorized | { problem: string }> {
  const refuse = (problem: string) => ({ problem: `${quoted(id)}: ${problem}` })
  let saved
  try {
    saved = await settings(access.project)
  } catch (error) {
    return refuse((error as Error).message)
  }
  const approved = saved.grants.find(grant => grant.id === id)
  if (!approved) return refuse('This project has no such grant.')
  const { grant, revision } = approved
  if (revision !== operation.revision) return refuse('This grant has changed since it was selected.')
  const use = useOf(grant)
  if (use !== operation.use) return refuse(`It is approved for ${uses[use]} and not for ${uses[operation.use]}.`)
  const wrongBuild = buildProblem(access, grant)
  if (wrongBuild) return refuse(wrongBuild)
  if (operation.use !== 'read' && 'destination' in grant && operation.destination !== grant.destination) return refuse('It is approved for another destination.')
  if (operation.use === 'report' && grant.purpose === 'report') {
    const problem = reportProblem(access, grant, operation)
    if (problem) return refuse(problem)
  }

  const authorized: Authorized = { ...approved }
  if ('extension' in grant) {
    if (operation.use !== 'report' || !operation.request) return authorized
    const requests = fitting(grant.requests, operation.request, operation.results, grant.sameKey?.field)
    return typeof requests === 'string' ? refuse(requests) : { ...authorized, requests }
  }
  const connected = connectionOf(saved, grant)
  if (!connected) return refuse(`This project has no connection “${grant.connection}”.`)
  const problem = 'tool' in grant && toolProblem(grant, operation.definition)
  if (problem) return refuse(problem)
  const given = operation.use === 'read' ? selection('tool' in grant ? grant as ToolRead : {}, operation.arguments ?? {})
    : bind(grant as Called, operation.results)
  return typeof given === 'string' ? refuse(given) : { ...authorized, connected, arguments: given }
}
