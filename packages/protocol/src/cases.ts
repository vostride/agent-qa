import { z } from 'zod'
import { Build, Id as id, Input, type Control, type Recipe } from './base.ts'
import { Name } from './extension.ts'
import { JsonValue, parseMessage, rawNumber } from './json.ts'
import { placeholder, sameTab, stepsIn, timingProblem, when } from './timing.ts'

export { groups, needsTiming, sameTab, stepsIn, when } from './timing.ts'

const name = z.string().regex(/\S/, 'Expected nonempty text')
const variable = z.string().regex(/^[a-z_][\w-]*$/i, 'Use a name like item or new-item')
const version = Input.shape.version

export const AppPath = z.string()
  .regex(/^\/(?!\/)[^\\\x00-\x1f\x7f]*$/, 'Give a path on the app, starting with a single /')
  .refine((s) => !/\/(?:\.|%2e){1,2}(?:\/|$)/i.test(s.split(/[?#]/, 1)[0]!), 'Leave out . and .. path segments')
export const Method = z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
export type Method = z.infer<typeof Method>

const folder = Input.shape.before.regex(/^(?![a-z][a-z\d+.-]*:)[^\\\x00-\x1f]+$/i, 'Give a relative folder')
const relative = folder.refine((s) => !s.split('/').includes('..'), 'Give a relative path without ..')
const line = z.int().positive()
export const Source = z.discriminatedUnion('from', [
  z.strictObject({ from: z.enum(['message', 'fix', 'request']), words: name }),
  z.strictObject({ from: z.literal('page'), build: Build, observation: id, words: name }),
  z.strictObject({
    from: z.enum(['before', 'after']), file: relative, under: name.optional(), line, through: line, words: name,
  }).refine((s) => s.line <= s.through, { path: ['through'], error: 'The last line precedes the first' }),
])
export type Source = z.infer<typeof Source>

export const Expectation = z.strictObject({
  version, id, says: name, sources: z.array(Source), loss: z.literal(true).optional(),
})
export type Expectation = z.infer<typeof Expectation>

export const Proposal = Expectation.extend({
  as: id, surface: z.enum(['page', 'api', 'file', 'extension', 'command']), setup: z.string(), action: name,
})
export type Proposal = z.infer<typeof Proposal>

const person = { as: id, tab: id.optional() }
const scope = z.strictObject({ heading: name.optional(), record: name.optional() })
  .refine((s) => s.heading !== undefined || s.record !== undefined, 'Give a heading or a record')
const page = { ...person, path: AppPath.optional(), in: scope.optional() }

// Such as “jobs remind”: the name of an extension, and of something that it offers
const part = z.templateLiteral([Name, ' ', Name], 'Use an extension and a name, such as “webhooks calls”')
const none = z.never('Leave it out, because only a page has tabs').optional()
const extension = { as: id, tab: none, with: z.record(name, z.string()).optional() }
const column = z.union([
  name,
  z.array(name).nonempty().refine((columns) => new Set(columns).size === columns.length, 'A column is named twice'),
])
const pointer = z.string().regex(/^(?:\/(?:[^~]|~[01])*)?$/, 'Give a JSON pointer such as /items/0/name')

type Fields = Partial<Record<string, unknown>>

function describe(mistakes: z.core.$ZodIssue[]) {
  return mistakes.map(({ path, message }) => [...path.map(String), message].join(': ')).join('. ')
}

// A union alone would only say “Invalid input”. Where the fields tell which option was meant, its mistakes are named.
function choice(message: string, meant: (input: Fields) => number | undefined = () => undefined) {
  return {
    error({ input, errors }: { input?: unknown, errors?: z.core.$ZodIssue[][] }) {
      const given: Fields = input && typeof input === 'object' ? input : {}
      const mistakes = errors?.[meant(given) ?? -1]
      if (mistakes) return describe(mistakes)
      const fields = Object.keys(given)
      return fields.length ? message + '. Received ' + fields.join(', ') : message
    },
  }
}

const results = [
  z.strictObject({ ...person, result: id, field: z.enum(['status', 'loaded', 'scrollBefore', 'scrollAfter', 'dialog']) }),
  z.strictObject({ ...person, result: id, field: z.literal('body'), pointer: pointer.optional() }),
] as const
const output = z.strictObject({
  as: z.literal('visitor', 'Write visitor, because a command runs without a person'), tab: none, result: id, field: z.literal('output'),
})
const pageReads = [
  z.strictObject({ ...page, term: name }),
  z.strictObject({ ...page, role: id, name: z.string().optional(), all: z.literal(true).optional(), field: z.literal('clickable').optional() }),
  z.strictObject({ ...page, lines: z.literal(true), in: z.strictObject({ heading: name }).optional() }),
  z.strictObject({ ...page, column }),
  z.strictObject({ ...page, column, file: name, link: name }),
  z.strictObject({ ...page, header: z.literal(true), in: z.strictObject({ heading: name }).optional(), file: name, link: name }),
] as const
// What the browser can read. Only the runner can ask an extension or keep what a command prints.
export const AppRead = z.union([z.discriminatedUnion('field', results), ...pageReads],
  choice('Select one term, role, set of lines, table, file or step result', read => 'result' in read ? 0 : undefined))
export type AppRead = z.infer<typeof AppRead>
export const Read = z.union([
  z.discriminatedUnion('field', [...results, output]),
  z.strictObject({ ...extension, read: part, column: column.optional() }),
  ...pageReads,
], choice('Select one term, role, set of lines, table, file, step result or reading of an extension',
  read => 'read' in read ? 1 : 'result' in read ? 0 : undefined))
export type Read = z.infer<typeof Read>
export type ExtensionRead = Extract<Read, { read: string }>
export const ofCommand = (read: Read): read is Extract<Read, { field: 'output' }> => 'result' in read && read.field === 'output'
export const onPage = (read: Read): read is Exclude<AppRead, { result: string }> => !('result' in read || 'read' in read)

// What the form of a page sends for each of its names
export const FormFields = z.unknown().refine(value => !JSON.isRawJSON(value))
  .pipe(z.record(name, z.union([z.string(), z.number(), z.boolean(), rawNumber.transform(value => value.rawJSON)])))
const deciding = z.literal(true).optional()
const action = { ...person, deciding, result: id.optional() }
const dialog = z.enum(['accept', 'dismiss']).optional()
const makes = z.strictObject({ name: variable, key: name, where: z.record(name, z.string()) })

// The runner groups actions. The worker's single action carries no timing instruction.
function pageSteps<T extends z.ZodRawShape>(timing: T) {
  const browser = { ...action, dialog, ...timing }
  const target = { ...browser, role: id, name, in: scope.optional() }
  return [
    z.strictObject({ ...browser, do: z.literal('open'), path: AppPath }),
    z.strictObject({ ...browser, do: z.enum(['back', 'reload']) }),
    z.strictObject({ ...browser, do: z.literal('scroll'), y: z.int().nonnegative() }),
    z.strictObject({ ...browser, do: z.literal('press'), key: name }),
    z.strictObject({ ...target, do: z.literal('click'), makes: makes.optional() }),
    z.strictObject({ ...target, do: z.literal('type'), text: z.string() }),
    z.strictObject({ ...target, do: z.literal('choose'), option: z.string() }),
    z.strictObject({ ...target, do: z.enum(['check', 'uncheck']) }),
  ] as const
}
const request = z.strictObject({
  ...action, do: z.literal('request'), method: Method, path: AppPath, body: JsonValue.optional(), form: z.literal(true).optional(),
}).refine(({ body, form }) => !form || FormFields.safeParse(body).success, 'Give each field of the form in body by its name')
const noTiming = {
  error: (issue: z.core.$ZodRawIssue) => issue.code === 'unrecognized_keys' && issue.keys.includes('when')
    ? 'Leave out ' + issue.keys.join(' and ') + '. Only a page action or a request can be timed' : undefined,
}
const otherSteps = [
  z.strictObject({
    ...person, do: z.literal('wait'), is: z.string(), fail: z.string().optional(),
    reading: AppRead.optional(), row: name.optional(), column: name.optional(),
  }, noTiming).refine(({ reading, row, column }) => reading ? !row && !column : !!row && !!column,
    'Wait for a reading or for a row and column')
    .refine(({ is, fail }) => is !== fail, 'Wait for different success and failure values'),
  z.strictObject({ do: z.enum(['restart', 'update']), deciding }, noTiming),
] as const
const run = z.strictObject({ do: z.literal('run'), command: name, deciding, result: id.optional() }, {
  error: issue => issue.code === 'unrecognized_keys'
    ? 'Leave out ' + issue.keys.join(' and ') + '. A command runs without a person and takes only command, result and deciding' : undefined,
})
export const PageStep = z.discriminatedUnion('do', pageSteps({}))
export type PageStep = z.infer<typeof PageStep>
export const AppStep = z.discriminatedUnion('do', [...PageStep.options, request, ...otherSteps])
export type AppStep = z.infer<typeof AppStep>
const core = z.discriminatedUnion('do', [
  ...pageSteps({ when: z.enum(['at the same moment', 'before the answer']).optional() }),
  request.safeExtend({ when: z.literal('at the same moment', 'A request can only be timed at the same moment as another action').optional() }),
  ...otherSteps, run,
])
export const Step = z.union([core, z.strictObject({ ...extension, do: part, deciding }, noTiming)],
  choice('Give a step', step => typeof step.do === 'string' && step.do.includes(' ') ? 1 : 0))
export type Step = z.infer<typeof Step>
export type ExtensionStep = Extract<Step, { do: `${string} ${string}` }>
export const ofExtension = (step: Step): step is ExtensionStep => step.do.includes(' ')

export const Actions = z.array(Step).nonempty().superRefine((steps, ctx) => {
  if (ctx.issues.length) return
  const issue = timingProblem(steps)
  if (issue) ctx.addIssue({ code: 'custom', path: [issue.index, issue.field], message: issue.message })
})

// The writer supplies numbers as text so even a long decimal survives a JSON round trip.
export type Expected = string | null | Expected[] | { [key: string]: Expected }
export const Expected: z.ZodType<Expected> = z.lazy(() => z.union([
  z.string(), z.null(), z.array(Expected), z.record(z.string(), Expected),
]))
// A value and each error beside it may need corrections. Neither a slash nor a space can occur in a check ID.
export const crashId = (check: string, title: string) => `crash/${check} ${title}`
export const effectId = (target: string) => target.replace(/^crash\/(\S+) .+$/s, '$1')
export const ReplacementTarget = z.union([id, z.string().startsWith('crash/').refine(s => id.safeParse(effectId(s)).success)])
const check = { id, reading: id, or: id.optional(), given: z.literal(true).optional(), replaces: ReplacementTarget.optional() }
export const Check = z.union([
  z.strictObject({
    ...check, equals: Expected, kind: z.enum(['text', 'number', 'boolean']).optional(), inOrder: z.boolean().optional(),
  }),
  z.strictObject({ ...check, says: z.string().min(1) }),
  z.strictObject({ ...check, gone: z.literal(true) }),
], choice('Use one comparison, equals, says or gone. Write numbers and booleans as strings'))
export type Check = z.infer<typeof Check>

export function readingKeys(check: Check) {
  return check.or ? [check.reading, check.or] : [check.reading]
}

const recording = z.strictObject({
  version, expectation: id, ifBroken: name, data: z.literal('empty').optional(),
  people: z.record(id, z.strictObject({ javaScript: z.boolean() })).optional(),
  values: z.record(variable, z.strictObject({ startData: name })).optional(),
  steps: z.array(Step),
  readings: z.record(id, Read),
  checks: z.array(Check).nonempty(),
  control: z.union([
    z.strictObject({ as: z.record(id, id).refine((as) => Object.keys(as).length === 1, 'Replace one person') }),
    z.strictObject({ number: z.int().positive(), step: Step }),
  ], choice('Replace a person with as, or give a step and its number', control => 'step' in control ? 1 : undefined)).optional(),
  madeWith: z.strictObject({ 'playwright-core': name, chromium: name }).optional(),
})
export const Example = recording.pick({ steps: true, readings: true, checks: true, control: true }).superRefine(checkReferences())
export type Example = z.infer<typeof Example>

// Only the runner can place a reading at the step where a visit made it. An extension can also be read before the first one.
const savedRecording = recording.extend({ readAfter: z.record(id, z.int().nonnegative()).optional() })
export type Recording = z.infer<typeof savedRecording>
type Script = Omit<Recording, 'version' | 'expectation' | 'ifBroken'>

type Place = { as: string, tab?: string }

// The checks that an attempt can answer. Without the deciding step nothing is left to read of its result.
export function checksIn({ steps, readings, checks }: Recording, control?: Control) {
  if (control !== 'without the deciding step') return checks
  const step = steps.find(s => 'deciding' in s && s.deciding)
  const result = step && 'result' in step ? step.result : undefined
  if (!result) return checks
  return checks.flatMap(check => {
    const remaining = readingKeys(check).filter(key => {
      const read = readings[key]!
      return !('result' in read) || read.result !== result
    })
    if (!remaining.length) return []
    if (!check.or || remaining.length === 2) return [check]
    const { or, ...single } = check
    return [{ ...single, reading: remaining[0]! }]
  })
}

// What can be read of a step by its result.
export function fieldsOf(step: string) {
  if (step === 'run') return ['output']
  return step === 'request' ? ['status', 'body'] : ['loaded', 'dialog', 'scrollBefore', 'scrollAfter']
}

// Whose page or reply a control reads. The reply to a replaced step belongs to whoever takes that step instead.
export function readInControl(read: Read, control: Recording['control'], kind?: Control): Read {
  if (ofCommand(read)) return read
  if (kind === 'as another person' && control && 'as' in control && Object.hasOwn(control.as, read.as)) {
    return { ...read, as: control.as[read.as]! }
  }
  if (kind !== 'with another step' || !control || !('step' in control) || !('result' in read)) return read
  const { step } = control
  return 'as' in step && 'result' in step && step.result === read.result ? { ...read, as: step.as, tab: step.tab } : read
}

export function readingKey(recording: Pick<Recording, 'readings' | 'control'>, check: Check, person: string, control?: Control) {
  return readingKeys(check).find(key => readInControl(recording.readings[key]!, recording.control, control).as === person)
}

// A control keeps the original step numbers. In place of the omitted action
// it observes the page as the preceding step left it.
export function readingStep(recording: Recording, key: string, control?: Control) {
  const number = recording.readAfter?.[key]
  if (!number) return number
  const step = recording.steps[number - 1]!
  return control === 'without the deciding step' && 'deciding' in step && step.deciding ? number - 1 : number
}

// When the step list itself changes, move its readings along with it.
export function shiftReadings({ readAfter }: Recording, from: number, by: number) {
  if (readAfter) return Object.fromEntries(Object.entries(readAfter).map(([key, step]) => [key, step >= from ? step + by : step]))
}

const literalButton = '{button.literal}'

// Page text can contain placeholders. The prefix cannot be a binding because its only field would be .name.
export function literalButtonName(text: string) {
  return text.search(placeholder) < 0 ? text : literalButton + text
}

export function declaredNames({ values, steps }: Pick<Recording, 'values' | 'steps'>) {
  const names = new Set(Object.keys(values ?? {}))
  for (const step of steps) {
    if (step.do === 'click' && step.makes) names.add(step.makes.name)
  }
  return names
}

// Whether a check wants a value that was saved on the way, and so another one in each attempt.
export function wantsSaved(check: Check, names: Set<string>) {
  const wanted = 'says' in check ? check.says : 'equals' in check ? JSON.stringify(check.equals) : ''
  return wanted.matchAll(placeholder).some(([, key]) => names.has(key!))
}

// Preflight keeps placeholders so one missing value cannot hide other missing inputs.
function variables(
  recording: Pick<Recording, 'values' | 'steps'>, startData?: Recipe['startData'], names = declaredNames(recording), report?: Report,
) {
  const available = new Map<string, string>()
  const created = new Set<string>()
  const declared = new Set(names)
  for (const [key, { startData: label }] of Object.entries(recording.values ?? {})) {
    const value = startData && Object.hasOwn(startData, label) ? startData[label] : undefined
    if (startData && value === undefined) {
      const message = 'Unknown startData entry “' + label + '”'
      if (!report) throw new ReferenceError(message)
      report(['values'], message, `Add “${label}” and its value to recipe.startData.`)
    }
    available.set(key, value ?? '{' + key + '}')
    available.set(key + '.name', label)
  }

  function expand(value: unknown, literal = false): unknown {
    if (typeof value === 'string') {
      return value.replaceAll(placeholder, (token, key, field = '') => {
        const bound = available.get(key + field)
        if (bound !== undefined) return bound
        // Text of the app can itself be a template. Only its declared names are ours.
        if (literal && !declared.has(key)) return token
        throw new ReferenceError('No value for ' + token + ' at this step')
      })
    }
    if (Array.isArray(value)) return value.map((part) => expand(part, literal))
    if (!value || typeof value !== 'object' || JSON.isRawJSON(value)) return value
    return expandFields(value, literal)
  }

  function expandFields(value: object, literal = false) {
    return Object.fromEntries(Object.entries(value).map(([key, part]) =>
      [key, expand(part, literal || key === 'text' || key === 'body')]))
  }

  function checkFile(read: Read) {
    if ('file' in read && !created.has(read.file)) {
      throw new ReferenceError('Use the key of a row that a click created for file “' + read.file + '”')
    }
  }

  return {
    step(step: Step) {
      if (step.do === 'run' || ofExtension(step)) return Step.parse(step)
      if (step.do === 'click' && step.makes && available.has(step.makes.name)) {
        throw new ReferenceError('Duplicate binding “' + step.makes.name + '”')
      }
      if (step.do === 'wait' && step.reading) checkFile(step.reading)
      if (step.do === 'click' && step.name.startsWith(literalButton)) {
        const { name, ...rest } = step
        return Step.parse({ ...expandFields(rest), name: name.slice(literalButton.length) })
      }
      return Step.parse(expand(step))
    },
    read(read: Read) {
      if ('read' in read) return Read.parse(read)
      checkFile(read)
      return Read.parse(expand(read))
    },
    expected(check: Check) {
      if ('gone' in check || !wantsSaved(check, declared)) return
      return Expected.parse(expand('says' in check ? check.says : check.equals, true))
    },
    bind(key: string, value: string) {
      if (available.has(key)) throw new ReferenceError('Duplicate binding “' + key + '”')
      declared.add(key)
      available.set(key, value)
      created.add('{' + key + '}')
    },
  }
}

type Outcome = { outcome: 'done' | 'not sent' | 'unknown', made?: Record<string, string> }

export function bindings(recording: Pick<Recording, 'values' | 'steps'>, startData: Recipe['startData'], names?: Set<string>) {
  const { step, read, expected, bind } = variables(recording, startData, names)
  return {
    step, read, expected,
    record(action: Step, result: Outcome) {
      if (action.do !== 'click' || !action.makes || result.outcome !== 'done') return
      const key = action.makes.name
      const made = result.made
      if (!made || Object.keys(made).length !== 1 || !Object.hasOwn(made, key) || !name.safeParse(made[key]).success) {
        throw new Error('Expected one new key for “' + key + '”')
      }
      bind(key, made[key]!)
    },
  }
}

type Path = (string | number)[]
type Report = (path: Path, message: string, remedy?: string) => void

export function missingSignIn(recipe: Recipe, as: string) {
  if (as !== 'visitor' && !Object.hasOwn(recipe.people, as)) return `Add “${as}” and their sign-in path to recipe.people.`
}

function validateSequence(
  recording: Script, tell: Report, recipe?: Recipe, names = declaredNames(recording), alternative = recording.control,
): Report {
  const { steps, readings, people, checks } = recording
  const told = new Set<string>()
  const report: Report = (path, message, remedy) => {
    const key = JSON.stringify([path, message])
    if (told.has(key)) return
    told.add(key).add(JSON.stringify(path))
    tell(path, message, remedy)
  }
  const tabs = new Map<string, Set<string>>()
  const results = new Map<string, Place & { do: string }>()
  const actors = new Set<string>()
  function person(as: string, path: Path) {
    const remedy = recipe && missingSignIn(recipe, as)
    if (remedy) report(path, 'Unknown person “' + as + '”', remedy)
  }
  for (const as of Object.keys(people ?? {})) person(as, ['people', as])

  function place({ as, tab = 'main' }: Place, path: Path, needsPage: boolean) {
    person(as, [...path, 'as'])
    actors.add(as)
    if (needsPage && !tabs.get(as)?.has(tab)) report([...path, 'tab'], 'Open tab “' + tab + '” as ' + as + ' first')
  }

  function reading(read: Read, path: Path, after = steps.length) {
    if (!ofCommand(read)) place(read, path, onPage(read) && !read.path)
    if (!('result' in read)) return
    const { result, field } = read
    const source = results.get(result)
    if (!source) {
      // Renaming a shared reading to match only this step would break the other one.
      if (alternative && 'step' in alternative && alternative.number <= after && 'result' in alternative.step && alternative.step.result === result) {
        const index = alternative.number - 1
        if (fieldsOf(steps[index]!.do).includes(field)) {
          report(['steps', index, 'result'], 'Write "result": ' + JSON.stringify(result) + ' on both the step and its replacement')
          return
        }
      }
      const others = results.entries().filter(([, step]) => sameTab(step, read) && fieldsOf(step.do).includes(field)).map(([name]) => '“' + name + '”').toArray()
      report([...path, 'result'], 'No earlier result “' + result + '”. ' +
        (others.length ? 'Use ' + others.join(' or ') : 'Add "result": "' + result + '" to the step it comes from'))
    } else if (!fieldsOf(source.do).includes(field)) {
      report([...path, 'field'], 'A ' + source.do + ' step has no ' + field + ' result. Read ' + fieldsOf(source.do).join(' or '))
    } else if (!sameTab(source, read)) {
      report([...path, 'result'], 'No earlier result “' + result + '” in this tab. Read it as ' + source.as + ' in tab “' + (source.tab ?? 'main') + '”')
    }
  }

  let path: Path = ['values']
  try {
    const timing = timingProblem(steps)
    if (timing) report(['steps', timing.index, timing.field], timing.message)
    const params = variables(recording, recipe?.startData, names, report)
    let decided = false
    let updated = false
    for (const [i, step] of steps.entries()) {
      path = ['steps', i]
      if ('deciding' in step && step.deciding) {
        if (decided) report([...path, 'deciding'], 'Only one step can be deciding')
        decided = true
      }
      if (step.do === 'update') {
        if (updated) report(path, 'A recording can switch builds only once')
        updated = true
      }
      if ('result' in step && step.result) {
        if (results.has(step.result)) report([...path, 'result'], 'Duplicate result “' + step.result + '”')
        else results.set(step.result, { as: 'visitor', ...step })
      }
      if (!('as' in step)) continue
      if (step.do === 'open') tabs.getOrInsertComputed(step.as, () => new Set()).add(step.tab ?? 'main')
      if (step.do === 'wait' && step.reading) {
        if (!sameTab(step, step.reading)) report([...path, 'reading'], 'Wait in the same tab as the reading')
        reading(step.reading, [...path, 'reading'], i)
      } else {
        place(step, path, !ofExtension(step) && (step.do !== 'request' || (step.tab ?? 'main') !== 'main'))
      }
      const taken = step.do === 'type' && Object.keys(readings).find(key => 'read' in readings[key]! && step.text.includes('{' + key + '}'))
      if (taken) report([...path, 'text'], 'No step can type what the reading “' + taken + '” finds yet')
      params.step(step)
      if (step.do === 'click' && step.makes) {
        path = [...path, 'makes', 'name']
        params.bind(step.makes.name, '{' + step.makes.name + '}')
      }
    }
    for (const [key, number] of Object.entries(recording.readAfter ?? {})) {
      const read = readings[key]
      const open = read && onPage(read) && !read.path && steps.slice(0, number).some(s => s.do === 'open' && sameTab(s, read))
      if (when(steps[number])) {
        report(['readAfter', key], 'Read only after all the timed actions have finished')
      } else if (number > steps.length || !open && !(read && 'read' in read)) {
        report(['readAfter', key], 'Read an extension or the open page at an existing step')
      }
    }
    for (const [key, read] of Object.entries(readings)) {
      path = ['readings', key]
      reading(read, path)
      params.read(read)
    }
    for (const [i, check] of checks.entries()) {
      path = ['checks', i]
      params.expected(check)
    }

    const { control } = recording
    if (control && 'as' in control) {
      for (const [from, to] of Object.entries(control.as)) {
        path = ['control', 'as', from]
        if (!actors.has(from)) report(path, 'Nobody acted or read as “' + from + '”')
        if (from === to) report(path, 'Choose another person')
        person(to, path)
        const issue = timingProblem(stepsIn(recording, 'as another person'))
        if (issue && !timing) report(path, issue.message + ' (step ' + (issue.index + 1) + ')')
      }
    } else if (control) {
      if (control.number > steps.length) {
        report(['control', 'number'], 'Replace one of the steps, counting from 1')
      } else {
        const replaced = {
          ...recording, steps: steps.with(control.number - 1, control.step), control: undefined,
          readings: Object.fromEntries(Object.entries(readings).map(([key, read]) => [key, readInControl(read, control, 'with another step')])),
        }
        validateSequence(replaced, (at, message, remedy) => {
          // Outside of this step the recording has the same mistake without its control, maybe in other words.
          if (at[0] === 'steps' && at[1] === control.number - 1) report(['control', 'step', ...at.slice(2)], message, remedy)
          else if (!told.has(JSON.stringify(at))) report(['control', 'step'], message + ' (' + at.join('.') + ')', remedy)
        }, recipe, names.union(declaredNames(replaced)), { number: control.number, step: steps[control.number - 1]! })
      }
    }
  } catch (error) {
    if (error instanceof z.ZodError) {
      for (const issue of error.issues) report([...path, ...issue.path.map(String)], issue.message)
    } else if (error instanceof ReferenceError) report(path, error.message)
    else throw error
  }
  return report
}

// An extension answers with one value, a list of values or a list of rows. Every cell is compared as text.
function answerProblem(equals: Expected, column?: string | string[]) {
  const names = column === undefined ? undefined : [column].flat()
  const cell = z.string()
  const row = names
    ? z.union([z.strictObject(Object.fromEntries(names.map(name => [name, cell]))), names.length > 1 ? z.array(cell).length(names.length) : cell])
    : z.union([z.record(z.string(), cell), z.array(cell).nonempty()])
  if ((names ? z.array(row) : z.union([cell, z.array(cell), z.array(row)])).safeParse(equals).success) return
  const columns = names ?? ['Title']
  const rows = [Object.fromEntries(columns.map(name => [name, '…'])), names?.length === 1 ? '…' : columns.map(() => '…')]
  return (names ? 'Write a list of rows' : 'Write one text, a list of texts or a list of rows') + ' such as ' +
    rows.map(example => JSON.stringify([example])).join(' or ') + '. Every cell is text, and an empty one is ""'
}

const duplicate = (id: string) => 'Duplicate ID “' + id + '”. Give each expectation and each check its own'

function validateComparison(check: Check, read: Read, path: Path, report: Report) {
  if ('gone' in check) {
    if (!onPage(read)) report([...path, 'gone'], 'Only a page can show that something is gone. ' + ('read' in read ? 'For an empty list write "equals": []' : 'Use equals or says'))
    else if (!read.in) {
      report([...path, 'gone'], 'Give its reading "in", the heading or record around it. For a message, read "all" and compare with []')
    }
  }
  if (!('equals' in check)) return
  if ('read' in read || ofCommand(read)) {
    // Each number is text by then, so another type would never fit.
    if (check.kind) report([...path, 'kind'], 'Leave out kind. What comes from an extension or a command is compared as text')
    const problem = 'read' in read ? answerProblem(check.equals, read.column)
      : typeof check.equals === 'string' ? undefined : 'Write the whole output as one text, or use says for a part of it'
    if (problem) report([...path, 'equals'], problem)
  } else if ('column' in read) {
    const width = typeof read.column === 'string' ? 1 : read.column.length
    const record = onPage(read) && read.in?.record
    const row = (value: Expected) => width === 1 ? typeof value === 'string'
      : Array.isArray(value) && value.length === width && value.every((cell) => typeof cell === 'string')
    if (!(record ? row(check.equals) : Array.isArray(check.equals) && check.equals.every(row))) {
      report([...path, 'equals'], 'Give one cell per column and keep the cells of each row together')
    } else if (record && width > 1 && !check.inOrder) {
      report([...path, 'inOrder'], 'Set inOrder to true, because each cell of a row belongs to its column')
    }
  }
}

function validateRecording(recording: Script, tell: Report, recipe?: Recipe, ids = new Set<string>()) {
  // A mistake shared by both readings belongs to the check just once.
  const report = validateSequence(recording, tell, recipe)
  const { checks, readings } = recording
  if (checks.every((c) => c.given)) report(['checks'], 'Check an effect as well as the setup')
  for (const [i, check] of checks.entries()) {
    const path = ['checks', i]
    if (ids.has(check.id)) report([...path, 'id'], duplicate(check.id))
    ids.add(check.id)
    const keys = readingKeys(check)
    for (const [index, key] of keys.entries()) {
      if (!Object.hasOwn(readings, key)) report([...path, index ? 'or' : 'reading'], 'Unknown reading “' + key + '”')
      else validateComparison(check, readings[key]!, path, report)
    }
    if (!check.or || !keys.every(key => Object.hasOwn(readings, key))) continue
    const left = readings[check.reading]!
    const right = readings[check.or]!
    const { control } = recording
    if (left.as === right.as) {
      report([...path, 'or'], 'Choose readings from two different people')
    } else if (control) {
      const kind = 'as' in control ? 'as another person' : 'with another step'
      if (readInControl(left, control, kind).as === readInControl(right, control, kind).as) {
        report(['control', 'as' in control ? 'as' : 'step'], 'Keep two different people for the check “' + check.id + '”')
      }
    }
  }
}

function reportTo(ctx: z.RefinementCtx): Report {
  return (path, message, remedy) => ctx.addIssue({ code: 'custom', path, message: remedy ? message + '. ' + remedy : message })
}

function checkReferences(recipe?: Recipe) {
  return (value: Script, ctx: z.RefinementCtx) => {
    if (ctx.issues.length) return
    validateRecording(value, reportTo(ctx), recipe)
  }
}

export const Recording = savedRecording.superRefine(checkReferences())

// Report each missing input once so the recipe can be fixed in one go.
export function recordingProblem(recording: Recording, recipe: Recipe) {
  const checked = savedRecording.safeParse(recording)
  if (!checked.success) return { details: checked.error.issues[0]!.message }
  const problems: { details: string, remedy?: string }[] = []
  validateRecording(checked.data, (_, details, remedy) => {
    if (!problems.some(p => p.remedy === remedy)) problems.push({ details, remedy })
  }, recipe)
  if (problems.length) return {
    details: problems.map(p => p.details).join('\n'),
    remedy: problems.flatMap(p => p.remedy ?? []).join('\n') || undefined,
  }
}

// A session can propose a replacement check. The runner supplies the browser versions.
export function recordingFor(recipe?: Recipe) {
  return recording.omit({ madeWith: true }).superRefine(checkReferences(recipe))
}

export const Decision = z.strictObject({ title: name, words: name })
export type Decision = z.infer<typeof Decision>

export const Asked = Input.extend({
  before: folder,
  after: folder,
  request: z.string().optional(),
  earlier: folder.optional(),
  accessibility: z.enum(['warning', 'error']).default('warning'),
  decisions: z.array(Decision).default([]),
  cases: z.array(z.strictObject({ expectation: Expectation, recording })).default([]),
}).superRefine(({ cases, recipe, request, message, earlier, decisions }, ctx) => {
  if (ctx.issues.length) return
  const report = reportTo(ctx)
  for (const [as, signIn] of Object.entries(recipe.people)) {
    const path = ['recipe', 'people', as]
    if (as === 'visitor') report(path, 'A visitor cannot sign in')
    if (!id.safeParse(as).success) report(path, 'Invalid person name')
    if (!AppPath.safeParse(signIn).success) report(path, 'Give a sign-in path on the app')
  }
  if (!earlier && decisions.length) report(['decisions'], 'A decision needs an earlier run')
  const titles = new Set<string>()
  for (const [i, { title }] of decisions.entries()) {
    if (titles.has(title)) report(['decisions', i, 'title'], 'Duplicate decision for “' + title + '”')
    titles.add(title)
  }

  const ids = new Set<string>()
  for (const [i, { expectation, recording }] of cases.entries()) {
    const path = ['cases', i, 'expectation']
    if (ids.has(expectation.id)) report([...path, 'id'], duplicate(expectation.id))
    ids.add(expectation.id)
    for (const [j, { from }] of expectation.sources.entries()) {
      if (!earlier && (from === 'fix' || from === 'page' || (from === 'request' && !request?.trim()) || (from === 'message' && !message.trim()))) {
        report([...path, 'sources', j, 'from'], 'No ' + from + ' to quote')
      }
    }
    const at: Report = (at, message, remedy) => report(['cases', i, 'recording', ...at], message, remedy)
    if (recording.expectation !== expectation.id) at(['expectation'], 'Expected “' + expectation.id + '”')
    validateRecording(recording, at, recipe, ids)
    for (const [j, check] of recording.checks.entries()) {
      if (check.replaces) at(['checks', j, 'replaces'], 'Only a session can propose a replacement')
    }
  }
})
export type Asked = z.infer<typeof Asked>

export function parseAsked(text: string): Asked {
  return Asked.parse(parseData(text))
}

// A union or an unknown key puts the issue on the containing object. Point to the field that needs changing.
function sourcePath(issue: z.core.$ZodIssue): PropertyKey[] {
  if (issue.code === 'unrecognized_keys') return [...issue.path, issue.keys[0]!]
  if (issue.code === 'invalid_union') {
    const first = issue.errors.find(branch => describe(branch) === issue.message)?.[0]
    if (first) return [...issue.path, ...sourcePath(first)]
  }
  return [...issue.path]
}

// Only a rejected input needs line numbers. The JSON is valid and its keys are unique.
export function explainInput(text: string, error: z.ZodError) {
  const lines = new Map<string, number>()
  const path: (string | number | null)[] = [] // null before an object's next key, a number for an array index
  for (const [i, line] of text.split(/\r\n?|\n/).entries()) {
    for (const [token] of line.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\],]|[\w.+-]+/g)) {
      const key = path.at(-1)
      if (token === '}' || token === ']') path.pop()
      else if (token === ',') path[path.length - 1] = typeof key === 'number' ? key + 1 : null
      else {
        if (key === null) path[path.length - 1] = JSON.parse(token)
        lines.getOrInsert(JSON.stringify(path), i + 1)
        if (token === '{') path.push(null)
        if (token === '[') path.push(0)
      }
    }
  }
  return error.issues.map(issue => {
    const at = sourcePath(issue)
    // A missing field belongs on the line of its parent.
    while (at.length && !lines.has(JSON.stringify(at))) at.pop()
    return z.prettifyError({ issues: [issue] }) + ' (line ' + lines.get(JSON.stringify(at)) + ')'
  }).join('\n')
}

// JSON.parse keeps only the last occurrence. Check the keys in the original, valid JSON.
export function parseData(text: string): unknown {
  const input: unknown = parseMessage(text)
  const objects: Set<string>[] = []
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"(?:\s*:)?|[{}]/g)) {
    if (token === '{') objects.push(new Set())
    else if (token === '}') objects.pop()
    else if (token.endsWith(':')) {
      const key: string = JSON.parse(token.slice(0, -1))
      const seen = objects.at(-1)!
      if (seen.has(key)) throw new SyntaxError('Duplicate key “' + key + '”')
      if (key === '__proto__') throw new SyntaxError('Unsupported key “' + key + '”')
      seen.add(key)
    }
  }
  return input
}
