import { z } from 'zod'
import { Answer } from './base.ts'
import { Method } from './cases.ts'
import { Name } from './extension.ts'

// What a project lets vostride read from its connected tools and report to others. A person writes each grant, and all
// of it is kept in their home folder, never in a build. A name that isn't here is refused.

const line = z.string().regex(/\S/, 'Expected nonempty text').regex(/^\P{Cc}*$/u, 'Write it on one line')
const version = z.string().regex(/^(?:[a-f\d]{40}|[a-f\d]{64})$/, 'Give a whole commit or the hash of a copied build')
// JSON.parse has already rounded a longer number, and another room could hide behind it.
const exact = (value: unknown): boolean => typeof value === 'number' ? !Number.isInteger(value) || Number.isSafeInteger(value)
  : typeof value !== 'object' || value === null || Object.values(value).every(exact)
const value = z.json().refine(exact, 'This number is too long to be compared exactly. Give it as text if the service takes that')
const values = z.record(line, value)

const whole = z.enum([
  'verdict', 'counts', 'caseUrl', 'message', 'commit', 'branch', 'report', 'bugs', 'difference',
  'bug.id', 'bug.title', 'bug.text', 'operation.id',
])
// What a finished check knows. A receipt holds what the destination answered when it got the first report, such as a ticket number.
const known = `Name a result: ${whole.options.join(', ')} or a field of the receipt, such as receipt.number`
export const Result = z.union([whole, z.templateLiteral(['receipt.', z.string().min(1)])], known)
export type Result = z.infer<typeof Result>
const Fields = z.record(line, z.union([Result, z.array(Result).nonempty()], known))
export type Fields = z.infer<typeof Fields>

type Issue = (path: PropertyKey[], message: string) => void
const issueTo = (ctx: z.core.$RefinementCtx): Issue => (path, message) => ctx.addIssue({ code: 'custom', path, message })

function onlyOnce(groups: Record<string, object | undefined>, issue: Issue) {
  const seen = new Set<string>()
  for (const [group, given = {}] of Object.entries(groups)) {
    for (const name of Object.keys(given)) {
      if (seen.has(name)) issue([group, name], `“${name}” already has a value in another list`)
      seen.add(name)
    }
  }
}

const read = z.literal('read', 'Write read or report')
const common = {
  audience: z.enum(['private', 'public']),
  // Only these two builds, such as for a pull request from a fork.
  scope: z.strictObject({ base: version, head: version }).optional(),
}
const tool = {
  connection: Name, tool: line, fixed: values.optional(),
  review: z.string().regex(/^[a-f\d]{64}$/, 'Copy the whole fingerprint that the inspection shows'),
}

// An identifier such as OPS-8 or 12. Free text could ask the server for anything.
const pattern = line.refine((text) => {
  try {
    // By itself too, or a bracket could end the group around it.
    return !!new RegExp(text, 'u') && !!wholeValue(text)
  } catch {
    return false
  }
}, 'Give a regular expression for the whole value, such as OPS-[0-9]{1,6}')
export const wholeValue = (text: string) => new RegExp(`^(?:${text})$`, 'u')

const ToolRead = z.strictObject({
  purpose: read, ...common, ...tool,
  choices: z.record(line, z.array(value).nonempty()).optional(), pattern: z.record(line, pattern).optional(),
}).superRefine(({ fixed, choices, pattern }, ctx) => onlyOnce({ fixed, choices, pattern }, issueTo(ctx)))

const ResourceRead = z.strictObject({
  purpose: read, ...common, connection: Name,
  uri: z.string().regex(/^[a-z][a-z\d+.-]*:[^\s{}\p{Cc}]+$/iu, 'Give the exact URI of one resource, such as manual://shop/shipping'),
})

// It looks for the receipt of a report whose answer was lost.
const Lookup = z.strictObject({
  purpose: read, use: z.literal('reconcile'), ...common, ...tool,
  destination: line, fields: Fields.optional(), receipt: line,
}).superRefine(({ fixed, fields }, ctx) => onlyOnce({ fixed, fields }, issueTo(ctx)))

const report = {
  purpose: z.literal('report'), ...common, destination: line,
  action: z.enum(['open', 'close', 'reply', 'summary']),
  when: z.strictObject({ branch: line.optional(), verdict: Answer.optional() }).optional(),
  // The skill of the project that asks for this report. Without it only somebody who starts a check can ask.
  instruction: z.strictObject({
    file: line.regex(/^(?:(?!\.{1,2}\/)[^/]+\/)*SKILL\.md$/, 'Give the path of a SKILL.md inside the app'), words: z.string().regex(/\S/).optional(),
  }).optional(),
  // For so many days the service answers the same value of this field with the first effect again.
  sameKey: z.strictObject({ field: line, days: z.int().positive() }).optional(),
}

type Group = { path: PropertyKey[]; fields: Fields; method?: Method }

function checkReport({ action, sameKey }: { action: string; sameKey?: { field: string } }, groups: Group[], issue: Issue) {
  for (const { path, fields } of groups) {
    for (const [name, wanted] of Object.entries(fields)) {
      for (const result of [wanted].flat()) {
        if (action === 'summary' && result.startsWith('bug.')) issue([...path, name], `A summary is not about one bug, so it has no ${result}`)
        if ((action === 'summary' || action === 'open') && result.startsWith('receipt.')) issue([...path, name], `No receipt exists yet when vostride sends this report`)
      }
    }
  }
  if (!sameKey) return
  // A reply about a bug and the one about its fix have the same bug.id, and the service would drop the second.
  const stable: unknown[] = action === 'open' || action === 'close' ? ['operation.id', 'bug.id'] : ['operation.id']
  const holds = ({ fields }: Group) => stable.includes(fields[sameKey.field])
  const reads = ({ method }: Group) => method === 'GET' || method === 'HEAD'
  if (!groups.some(holds) || !groups.every(group => holds(group) || reads(group))) {
    issue(['sameKey', 'field'], `Name a field that holds just ${stable.join(' or ')}, in every request that writes`)
  }
}

const ToolReport = z.strictObject({ ...report, ...tool, fields: Fields.optional(), receipt: line.optional() })
  .superRefine((grant, ctx) => {
    const { fixed, fields = {} } = grant
    onlyOnce({ fixed, fields }, issueTo(ctx))
    checkReport(grant, [{ path: ['fields'], fields }], issueTo(ctx))
  })

// Such as {number} in an address. {key.bot} stands for a key and stays as it is.
export const hole = /\{(?!key\.)([^{}]*)\}/

// In a query both + and %20 are a space.
export const querySpaces = (url: string) => url.replace(/\?.*$/s, query => query.replaceAll('+', '%20'))

// The order of fields in a JSON object changes neither a tool definition nor a fixed value.
export function orderedJson(input: unknown) {
  return JSON.stringify(input, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).toSorted().map(key => [key, value[key]])) : value)
}

const HttpRequest = z.strictObject({ method: Method, url: line, fixed: values.optional(), fields: Fields.optional() })
  .superRefine(({ url, fixed = {}, fields = {} }, ctx) => {
    const issue = issueTo(ctx)
    const sent = url.replaceAll(/\{[\w.-]+\}/g, 'x')
    if (!/^https?:\/\/[^/?#@{}]+\/[^#]*$/.test(url) || URL.parse(sent)?.href !== sent) {
      issue(['url'], 'Write the whole address as it is sent, such as https://chat.example.com/api/messages. Put only results into braces')
    }
    const holes = new Set(url.split(hole).filter((_, i) => i % 2))
    for (const name of holes) {
      if (!/^(?!body$)\w+$/.test(name)) issue(['url'], `Give the result at {${name}} a name of letters and digits, such as {number}`)
      else if (!Object.hasOwn(fields, name)) issue(['fields'], `Say which result stands at {${name}} in the address`)
      else if (Array.isArray(fields[name])) issue(['fields', name], 'Only one result fits into this place of the address')
    }
    onlyOnce({ fixed, fields }, issue)
    const places = [...Object.keys(fixed).map(name => ['fixed', name] as const), ...Object.keys(fields).map(name => ['fields', name] as const)]
    for (const [group, name] of places) {
      if (!/^(?:headers\.[a-z\d_-]+|body(?:\..+)?)$/.test(name) && !(group === 'fields' && holes.has(name))) {
        issue([group, name], 'Write body, body.<field> or headers.<name in lowercase>, or for a result a name that stands in braces in the address')
      }
      const around = places.find(([, other]) => name.startsWith(other + '.'))
      if (around) issue([group, name], `“${around[1]}” already covers it`)
    }
    for (const [name, value] of Object.entries(fixed)) {
      if (!name.startsWith('headers.')) continue
      if (typeof value !== 'string') issue(['fixed', name], 'Write a header as text')
      else if (name === 'headers.authorization' && !/\{key\.[a-z\d-]+\}/.test(value)) {
        issue(['fixed', name], 'Name the key, such as Bearer {key.bot}, and never write the key itself')
      }
    }
  })
export type HttpRequest = z.infer<typeof HttpRequest>

const ExtensionReport = z.strictObject({
  ...report, extension: Name,
  handler: z.union([z.enum(['open', 'close']), z.templateLiteral(['run_end:', z.string().regex(/^(?:0|[1-9]\d*)$/)])], 'Name open, close or run_end:0'),
  requests: z.array(HttpRequest).nonempty(),
}).superRefine((grant, ctx) => {
  const { action, handler, requests } = grant
  const issue = issueTo(ctx)
  const own = action === 'open' || action === 'close' ? action : 'run_end'
  if (handler.split(':', 1)[0] !== own) issue(['handler'], `The action “${action}” needs ${own === 'run_end' ? 'a handler such as run_end:0' : 'the handler ' + own}`)
  // Each may leave once. If two looked the same, a repeated one would pass for the other.
  const looks = requests.map(({ method, url, fixed = {}, fields = {} }) => {
    const address = querySpaces(url).split(hole).map((part, i) => i % 2 ? fields[part] : part)
    return orderedJson([method, address, fixed])
  })
  for (const [i, look] of looks.entries()) {
    if (looks.indexOf(look) < i) issue(['requests', i], 'It looks like an earlier one. Give them different fixed values to tell them apart')
  }
  checkReport(grant, requests.map(({ method, fields = {} }, i) => ({ path: ['requests', i, 'fields'], fields, method })), issue)
})

export const Grant = z.union([ToolRead, ResourceRead, Lookup, ToolReport, ExtensionReport])
export type Grant = z.infer<typeof Grant>
export type ToolRead = z.infer<typeof ToolRead>

// A union only says that nothing fits. Take the form that somebody began to write, so each mistake is named with its place.
export function grantForm(value: unknown) {
  const given = z.looseObject({}).safeParse(value).data ?? {}
  if (given.purpose === 'report') return 'extension' in given ? ExtensionReport : ToolReport
  if ('use' in given) return Lookup
  return 'uri' in given ? ResourceRead : ToolRead
}

// A tool as its server describes it, kept whole. Only its input has to have a known form.
export const Definition = z.looseObject({
  name: line, inputSchema: z.looseObject({}), outputSchema: z.looseObject({}).optional(), annotations: z.looseObject({}).optional(),
})
export type Definition = z.infer<typeof Definition>

const argument = z.string().regex(/^[^\0]*$/, 'Leave out the null character')
const Server = z.strictObject({
  name: Name,
  endpoint: z.string().refine((text) => {
    const url = URL.parse(text)
    return url?.protocol === 'https:' && url.href === text && !url.username && !url.password && !text.includes('#') &&
      !url.searchParams.keys().some((name) => /auth|credential|key|pass|secret|signature|token/i.test(name))
  }, 'Give the whole HTTPS address of the server, such as https://work.example.com/Press/mcp, without a key in it'),
  key: z.string().regex(/^[\x21-\x7e]+$/, 'Give the key alone, on one line without spaces').optional(),
})
const Launch = z.strictObject({
  name: Name,
  // An image that was built here and never pushed has only its ID.
  image: z.string().regex(/^(?:[a-z\d][\w.:/-]*@)?sha256:[a-f\d]{64}$/, 'Pin the image, such as manual@sha256: with its 64 digits, or its ID'),
  args: z.array(argument),
  environment: z.record(z.string().regex(/^[a-z_]\w*$/i, 'This is no name for a variable'), argument),
})
export const serverForm = (value: object) => 'image' in value ? Launch : Server
export type NewConnection = z.infer<typeof Server> | z.infer<typeof Launch>

const id = z.uuid()
const Approved = z.strictObject({
  id: Name, revision: id, grant: Grant,
  // The tool as it was when somebody approved it, and the delivery history to which a report belongs.
  definition: Definition.optional(), history: line.optional(),
})
export type Approved = z.infer<typeof Approved>

const unique = (names: string[]) => new Set(names).size === names.length
export const Connections = z.array(z.strictObject({
  project: z.string().min(1), connections: z.array(z.union([Server.extend({ id }), Launch.extend({ id })])), grants: z.array(Approved),
}).refine(({ connections, grants }) => unique(connections.map(({ name }) => name)) && unique(grants.map(({ id }) => id))))
  .refine((rows) => unique(rows.map(({ project }) => project)))
export type Connections = z.infer<typeof Connections>
