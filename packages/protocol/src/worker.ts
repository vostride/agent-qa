import { z } from 'zod'
import { Attempt, Build, Id } from './base.ts'
import { AppPath, AppRead, AppStep, Expected, PageStep, sameTab } from './cases.ts'

const text = z.string().regex(/\S/)
const status = z.int().min(100).max(599)
const index = z.int().positive()
// An address on the app that a page chose. It can begin with two slashes or contain a backslash, which no case may use.
const pagePath = z.string().startsWith('/')
const origin = z.string().regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/).refine(s => URL.canParse(s))
const proxy = z.string().regex(/^socks5:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/).refine(s => URL.canParse(s))
const person = z.strictObject({ proxy, signIn: AppPath.optional(), javaScript: z.boolean().optional(), origins: z.array(text).optional() })
const folder = z.string().regex(/^\/[^\\\x00-\x1f]+$/)
  .refine(path => path.slice(1).split('/').every(part => part && part !== '.' && part !== '..'))

export const Trial = Attempt.extend({ purpose: Attempt.shape.purpose.exclude(['start']) })
  .refine(a => (a.purpose === 'control') === !!a.control, { path: ['control'], error: 'Only a control needs its kind' })
export type Trial = z.infer<typeof Trial>

export function matchesBuild({ purpose, control }: Omit<Trial, 'id'>, build: Build) {
  if (purpose === 'look') return true
  if (purpose === 'before') return build === 'before'
  if (control === 'on the failing build') return build === 'failing'
  // Only the same control on the old build shows whether an error in it is new.
  return build === 'after' || !!control && build === 'before'
}

const onBuild = { attempt: Trial, build: Build }
const matching = ({ attempt, build }: { attempt: Trial, build: Build }) => matchesBuild(attempt, build)
const wrongBuild = { path: ['build'], error: 'This build does not match the purpose of the attempt' }

export const begin = {
  method: 'begin',
  params: z.strictObject({ ...onBuild, address: origin, people: z.record(Id, person), folder })
    .refine(matching, wrongBuild)
    .superRefine(({ people }, ctx) => {
      const proxies = new Set<string>()
      for (const [as, { signIn, proxy }] of Object.entries(people)) {
        if (as === 'visitor' ? signIn : !signIn) {
          ctx.addIssue({ code: 'custom', path: ['people', as, 'signIn'], message: 'Everyone except the visitor signs in' })
        }
        if (proxies.has(proxy)) ctx.addIssue({ code: 'custom', path: ['people', as, 'proxy'], message: 'Use a separate proxy for each person' })
        proxies.add(proxy)
      }
    }),
  result: z.strictObject({}),
} as const
export type Begin = z.infer<typeof begin.params>

export const prepare = {
  method: 'prepare',
  params: z.strictObject({
    attempt: Id, people: z.tuple([Id, Id]).refine(([a, b]) => a !== b, 'Prepare two different people'),
  }),
  result: z.strictObject({}),
} as const

// The worker waits for the runner to start matching requests before sending the input.
export const acting = {
  method: 'acting',
  params: z.strictObject({ attempt: Id, as: Id }),
  result: z.strictObject({}),
} as const

export const Violation = z.strictObject({
  rule: text, target: z.array(text).nonempty(), ancestry: text.optional(), text: z.string(), record: text.optional(),
  reason: text.optional(), actual: z.number().optional(), required: z.number().optional(),
})
export type Violation = z.infer<typeof Violation>

// The attempt supplies the folder. A worker can return only names within it.
export const FileName = text.regex(/^[^/\\\x00-\x1f]+$/).refine(s => s !== '.' && s !== '..')
const kept = z.array(FileName).refine(names => new Set(names).size === names.length, 'Duplicate file name').optional()
const page = { as: Id, path: pagePath, id: Id.optional(), step: index.optional(), afterDownload: z.literal(true).optional(), kept }
export const Scan = z.discriminatedUnion('state', [
  z.strictObject({ ...page, state: z.literal('complete'), status: status.max(499).optional(), violations: z.array(Violation) }),
  z.strictObject({ ...page, state: z.enum(['absent', 'failed']), reason: text }),
])
export type Scan = z.infer<typeof Scan>

const loadFailure = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['response', 'refused']), path: pagePath, status, document: z.literal(true).optional() }),
  z.strictObject({ kind: z.literal('request'), path: pagePath }),
  z.strictObject({ kind: z.literal('blocked'), origin: text }),
])
const pageState = z.strictObject({
  path: pagePath, documentNumber: z.int().nonnegative().optional(), status: status.optional(), empty: z.boolean().optional(),
  scriptErrors: z.array(text).optional(), notLoaded: z.array(loadFailure).optional(),
})

// A page can add the time to an address so that no cache answers it.
export const withoutTime = (path: string) => path.replaceAll(/\d{10,}/g, '…')

// A refusal answers a write. It does not by itself leave part of the page missing.
export function failedResources(page?: z.infer<typeof pageState>) {
  const failed = page?.notLoaded?.filter(f => f.kind !== 'refused') ?? []
  return new Set(failed.map(f => JSON.stringify('path' in f ? { ...f, path: withoutTime(f.path) } : f)))
}
export const hasFailedResource = (page?: z.infer<typeof pageState>) => failedResources(page).size > 0

// The requests and scripts that failed on a page.
export const failedOn = (page?: z.infer<typeof pageState>) => failedResources(page).union(new Set(page?.scriptErrors))

export const downloadStarted = 'A download started.'

const evidence = { kept, scan: Scan.optional() }
const effect = {
  ...evidence, after: pageState.optional(), changed: z.boolean().optional(),
  status: status.optional(), observed: z.string().optional(), loaded: z.boolean().optional(),
  scrollBefore: z.number().optional(), scrollAfter: z.number().optional(),
  dialog: z.strictObject({ text: z.string(), answer: z.enum(['accept', 'dismiss']) }).optional(),
  blockedBy: text.optional(),
}
const made = z.record(Id, text).refine(values => Object.keys(values).length === 1, 'Expected exactly one new key')
const form = z.strictObject({ path: pagePath, button: text, outcome: z.enum(['accepted', 'refused']) })

export const StepResult = z.discriminatedUnion('outcome', [
  z.strictObject({ ...effect, outcome: z.literal('done'), made: made.optional(), form: form.optional(), visibleInput: z.literal(true).optional() }),
  // The runner says when nothing was there to open or to type, such as a mail without a link.
  z.strictObject({
    ...effect, outcome: z.literal('not sent'), because: text, absentUnder: text.optional(), empty: z.enum(['link', 'code']).optional(),
  }),
  // The action may have taken effect even when the page did not match the recording.
  z.strictObject({ ...effect, outcome: z.literal('unknown'), because: text, mismatch: z.literal(true).optional() }),
])
export type StepResult = z.infer<typeof StepResult>

// A page can change its address without navigating, or send a background request to the very same URL.
export function isFormRefusal(page: StepResult['after']) {
  return page?.notLoaded?.some(f => f.kind === 'refused' && f.document)
}

const [done, notSent, unknown] = StepResult.options
// Comparison keys and request paths with their queries stay out of saved steps.
// A page can ask for a path that no case may use, such as one with two slashes at its start.
const transient = {
  optionKeys: z.array(z.string()).optional(),
  sent: z.array(z.strictObject({
    method: text, path: z.string().startsWith('/'), kind: z.enum(['document', 'write', 'request']), name: z.string().optional(),
    // The page left a write before its answer came.
    givenUp: z.literal(true).optional(),
  })).optional(),
  live: z.literal(true).optional(),
  // After a double click the reply tells about the second one, and here is the first.
  first: done.optional(),
  // Why the two clicks prove nothing even if their requests met.
  unproven: z.enum(['too slow', 'one form']).optional(),
}
export const StepReply = z.discriminatedUnion('outcome', [
  done.extend(transient), notSent.extend(transient), unknown.extend({ ...transient, originalRecords: z.array(text).optional() }),
])
export type StepReply = z.infer<typeof StepReply>

// Looks and pictures leave out a hidden input. Not even a check can read a withheld one.
const privateInput = z.enum(['hidden', 'withheld']).optional()
export const step = {
  method: 'step',
  params: z.strictObject({
    attempt: Id,
    step: AppStep.refine(action => 'as' in action, 'The runner changes or restarts the build'),
    timed: z.literal(true).optional(),
    twice: z.literal(true).optional(),
    privateInput,
  }).refine(({ timed, step }) => !timed || step.do !== 'wait', 'A wait cannot be simultaneous')
    .refine(({ timed, twice, step }) => !twice || timed && step.do === 'click', 'Only a timed click can be a double click'),
  result: StepReply,
} as const
export type StepParams = z.infer<typeof step.params>

export const late = {
  method: 'late',
  params: z.strictObject({
    attempt: Id,
    inputs: z.array(z.strictObject({ step: PageStep, privateInput })).min(2)
      .refine(inputs => inputs.every(({ step }) => sameTab(step, inputs[0]!.step)), 'Use the same person and tab'),
  }),
  result: z.strictObject({
    results: z.array(StepReply).nonempty(), timing: z.enum(['late', 'cancelled', 'waited']).optional(),
  }),
} as const
export type LateInput = z.infer<typeof late.params>['inputs'][number]
export type LateReply = z.infer<typeof late.result>

// Validate the syntax without replacing a number with its nearest JavaScript value.
const jsonText = z.string().refine(value => {
  try {
    JSON.parse(value)
    return true
  } catch {
    return false
  }
}, 'Expected a value encoded as JSON text')

// A visit may precede the case it suggests.
const identity = { id: Id, expectation: Id.optional(), check: Id.optional() }
const linked = (r: { expectation?: string, check?: string }) => !!r.expectation === !!r.check
const both = { path: ['check'], error: 'Give both the expectation and the check for a case' }
const observation = {
  ...identity, ...onBuild, ...evidence, person: Id, place: text, record: z.string(), field: z.array(text).nonempty(),
  step: index.optional(), blockedBy: text.optional(), after: pageState.optional(), log: z.array(z.string()).optional(),
  // What a check with a saved value wants in this attempt. The runner fills it in.
  expected: Expected.optional(),
}
export const Reading = z.discriminatedUnion('state', [
  z.strictObject({ ...observation, state: z.literal('read'), value: jsonText }),
  // The reason says how the app refused it. After a step with nothing to open or to type, the reading is empty.
  z.strictObject({
    ...observation, state: z.literal('not there'), anchor: text.optional(), reason: text.optional(), empty: z.literal(true).optional(),
  }),
  z.strictObject({ ...observation, state: z.literal('more than one'), reason: text.optional() }),
  // A control needs to distinguish a missing heading or table from a search there
  // that found no item. An empty list can also count beside another person's answer.
  z.strictObject({
    ...observation, state: z.literal('not read'), reason: text, notFound: z.enum(['place', 'item', 'entries']).optional(),
  }),
]).refine(matching, wrongBuild)
  .refine(r => linked(r) && (!!r.check || r.attempt.purpose === 'look'), both)
export type Reading = z.infer<typeof Reading>

export const read = {
  method: 'read',
  params: z.strictObject({ attempt: Id, ...identity, reading: AppRead }).refine(linked, both),
  result: Reading,
} as const
export type ReadParams = z.infer<typeof read.params>

export const look = {
  method: 'look',
  params: z.strictObject({ attempt: Id, as: Id, tab: Id.optional(), picture: z.boolean().optional() }),
  result: pageState.extend({ text: z.string(), notLoaded: z.array(loadFailure), ...evidence }),
} as const
export type LookParams = z.infer<typeof look.params>
export type LookResult = z.infer<typeof look.result>

export const end = {
  method: 'end',
  params: z.strictObject({ attempt: Id }),
  result: z.strictObject({}),
} as const
export type End = z.infer<typeof end.params>
