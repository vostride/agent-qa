import { z } from 'zod'
import { Build, Id as id, Input, type Control, type Recipe } from './base.ts'
import { Name } from './extension.ts'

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
  as: id, surface: z.enum(['page', 'api', 'file']), setup: z.string(), action: name,
})
export type Proposal = z.infer<typeof Proposal>

const person = { as: id, tab: id.optional() }
const scope = z.strictObject({ heading: name.optional(), record: name.optional() })
  .refine((s) => s.heading !== undefined || s.record !== undefined, 'Give a heading or a record')
const page = { ...person, path: AppPath.optional(), in: scope.optional() }

// Such as “jobs remind”: the name of an extension, and of something that it offers
const part = z.templateLiteral([Name, ' ', Name], 'Use an extension and a name, such as “webhooks calls”')
const none = z.never().optional()
const extension = { as: id, tab: none, with: z.record(name, z.string()).optional() }
const column = z.union([
  name,
  z.array(name).nonempty().refine((columns) => new Set(columns).size === columns.length, 'A column is named twice'),
])
const pointer = z.string().regex(/^(?:\/(?:[^~]|~[01])*)?$/, 'Give a JSON pointer such as /items/0/name')

function choice(message: string) {
  return {
    error({ input }: { input?: unknown }) {
      const fields = input && typeof input === 'object' ? Object.keys(input) : []
      return fields.length ? message + '. Received ' + fields.join(', ') : message
    },
  }
}

const appReads = [
  z.strictObject({ ...page, term: name }),
  z.strictObject({ ...page, role: id, name: z.string().optional(), all: z.literal(true).optional(), field: z.literal('clickable').optional() }),
  z.strictObject({ ...page, lines: z.literal(true), in: z.strictObject({ heading: name }).optional() }),
  z.strictObject({ ...page, column }),
  z.strictObject({ ...page, column, file: name, link: name }),
  z.strictObject({ ...page, header: z.literal(true), in: z.strictObject({ heading: name }).optional(), file: name, link: name }),
  z.strictObject({ ...person, result: id, field: z.enum(['status', 'loaded', 'scrollBefore', 'scrollAfter', 'dialog']) }),
  z.strictObject({ ...person, result: id, field: z.literal('body'), pointer: pointer.optional() }),
] as const
// What the browser can read. Only the runner can ask an extension.
export const AppRead = z.union(appReads, choice('Select one term, role, set of lines, table, file or step result'))
export type AppRead = z.infer<typeof AppRead>
export const Read = z.union([...appReads, z.strictObject({ ...extension, read: part, column: column.optional() })],
  choice('Select one term, role, set of lines, table, file, step result or reading of an extension'))
export type Read = z.infer<typeof Read>
export type ExtensionRead = Extract<Read, { read: string }>
export const onPage = (read: Read): read is Exclude<AppRead, { result: string }> => !('result' in read || 'read' in read)

// What the form of a page sends for each of its names
export const FormFields = z.record(name, z.union([z.string(), z.number(), z.boolean()]))
const deciding = z.literal(true).optional()
const action = { ...person, deciding, result: id.optional() }
const dialog = z.enum(['accept', 'dismiss']).optional()
const browser = { ...action, dialog }
const target = { ...browser, role: id, name, in: scope.optional() }
const makes = z.strictObject({ name: variable, key: name, where: z.record(name, z.string()) })

export const AppStep = z.discriminatedUnion('do', [
  z.strictObject({ ...browser, do: z.literal('open'), path: AppPath }),
  z.strictObject({ ...browser, do: z.enum(['back', 'reload']) }),
  z.strictObject({ ...browser, do: z.literal('scroll'), y: z.int().nonnegative() }),
  z.strictObject({ ...browser, do: z.literal('press'), key: name }),
  z.strictObject({ ...target, do: z.literal('click'), makes: makes.optional() }),
  z.strictObject({ ...target, do: z.literal('type'), text: z.string() }),
  z.strictObject({ ...target, do: z.literal('choose'), option: z.string() }),
  z.strictObject({ ...target, do: z.enum(['check', 'uncheck']) }),
  z.strictObject({
    ...action, do: z.literal('request'), method: Method, path: AppPath, body: z.json().optional(), form: z.literal(true).optional(),
  }).refine(({ body, form }) => !form || FormFields.safeParse(body).success, 'Give each field of the form in body by its name'),
  z.strictObject({
    ...person, do: z.literal('wait'), is: z.string(), fail: z.string().optional(),
    reading: AppRead.optional(), row: name.optional(), column: name.optional(),
  }).refine(({ reading, row, column }) => reading ? !row && !column : !!row && !!column,
    'Wait for a reading or for a row and column')
    .refine(({ is, fail }) => is !== fail, 'Wait for different success and failure values'),
  z.strictObject({ do: z.enum(['restart', 'update']), deciding }),
])
export type AppStep = z.infer<typeof AppStep>
export const Step = z.union([AppStep, z.strictObject({ ...extension, do: part, deciding })], {
  // Without this, a mistake in any step would only be “Invalid input”
  error(issue) {
    if (issue.code !== 'invalid_union') return
    const input = issue.input as { do?: unknown } | undefined
    const found = issue.errors[typeof input?.do === 'string' && input.do.includes(' ') ? 1 : 0]
    return found?.map(({ path, message }) => [...path.map(String), message].join(': ')).join('. ')
  },
})
export type Step = z.infer<typeof Step>
export type ExtensionStep = Extract<Step, { do: `${string} ${string}` }>
export const ofExtension = (step: Step): step is ExtensionStep => step.do.includes(' ')

// The writer supplies numbers as text so even a long decimal survives a JSON round trip.
export type Expected = string | null | Expected[] | { [key: string]: Expected }
export const Expected: z.ZodType<Expected> = z.lazy(() => z.union([
  z.string(), z.null(), z.array(Expected), z.record(z.string(), Expected),
]))
const check = { id, reading: id, given: z.literal(true).optional(), replaces: id.optional() }
export const Check = z.union([
  z.strictObject({
    ...check, equals: Expected, kind: z.enum(['text', 'number', 'boolean']).optional(), inOrder: z.boolean().optional(),
  }),
  z.strictObject({ ...check, says: z.string().min(1) }),
  z.strictObject({ ...check, gone: z.literal(true) }),
], choice('Use one comparison, equals, says or gone. Write numbers and booleans as strings'))
export type Check = z.infer<typeof Check>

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
  ], choice('Replace a person with as, or give a step and its number')).optional(),
  madeWith: z.strictObject({ 'playwright-core': name, chromium: name }).optional(),
})
export const Example = recording.pick({ steps: true, readings: true, checks: true, control: true })
export type Example = z.infer<typeof Example>

// Only the runner can place a page reading at the step where a visit made it.
const savedRecording = recording.extend({ readAfter: z.record(id, z.int().positive()).optional() })
export type Recording = z.infer<typeof savedRecording>

type Place = { as: string, tab?: string }
export const sameTab = (a: Place, b: Place) => a.as === b.as && (a.tab ?? 'main') === (b.tab ?? 'main')

// The checks that an attempt can answer. Without the deciding step nothing is left to read of its result.
export function checksIn({ steps, readings, checks }: Recording, control?: Control) {
  if (control !== 'without the deciding step') return checks
  const step = steps.find(s => 'deciding' in s && s.deciding)
  const result = step && 'result' in step ? step.result : undefined
  return checks.filter(({ reading }) => {
    const read = readings[reading]!
    return !result || !('result' in read) || read.result !== result
  })
}

// Whose page or reply a control reads. The reply to a replaced step belongs to whoever takes that step instead.
export function readInControl(read: Read, control: Recording['control'], kind?: Control): Read {
  if (kind === 'as another person' && control && 'as' in control) return { ...read, as: control.as[read.as] ?? read.as }
  if (kind !== 'with another step' || !control || !('step' in control) || !('result' in read)) return read
  const { step } = control
  return 'result' in step && step.result === read.result ? { ...read, as: step.as, tab: step.tab } : read
}

// A control keeps the original step numbers. In place of the omitted action
// it observes the page as the preceding step left it.
export function readingStep(recording: Recording, key: string, control?: Control) {
  const number = recording.readAfter?.[key]
  if (typeof number !== 'number') return
  const step = recording.steps[number - 1]!
  return control === 'without the deciding step' && 'deciding' in step && step.deciding ? number - 1 : number
}

// When the step list itself changes, move its readings along with it.
export function shiftReadings({ readAfter }: Recording, from: number, by: number) {
  if (readAfter) return Object.fromEntries(Object.entries(readAfter).map(([key, step]) => [key, step >= from ? step + by : step]))
}

const placeholder = /\{([a-z_][\w-]*)(\.[\w.-]+)?\}/gi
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
    if (!value || typeof value !== 'object') return value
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
      if (ofExtension(step)) return Step.parse(step)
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

function validateSequence(recording: Recording, report: Report, recipe?: Recipe, names = declaredNames(recording)) {
  const { steps, readings, people, checks } = recording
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

  function reading(read: Read, path: Path) {
    place(read, path, onPage(read) && !read.path)
    if (!('result' in read)) return
    const source = results.get(read.result)
    if (!source || !sameTab(source, read)) {
      report([...path, 'result'], 'No earlier result “' + read.result + '” in this tab')
    } else if ((source.do === 'request') !== (read.field === 'status' || read.field === 'body')) {
      report([...path, 'field'], 'A ' + source.do + ' step has no ' + read.field + ' result')
    }
  }

  let path: Path = ['values']
  try {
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
      if (!('as' in step)) continue
      if (step.do === 'open') tabs.getOrInsertComputed(step.as, () => new Set()).add(step.tab ?? 'main')
      if (step.do === 'wait' && step.reading) {
        if (!sameTab(step, step.reading)) report([...path, 'reading'], 'Wait in the same tab as the reading')
        reading(step.reading, [...path, 'reading'])
      } else {
        place(step, path, !ofExtension(step) && (step.do !== 'request' || (step.tab ?? 'main') !== 'main'))
      }
      params.step(step)
      if ('result' in step && step.result) {
        if (results.has(step.result)) report([...path, 'result'], 'Duplicate result “' + step.result + '”')
        results.set(step.result, step)
      }
      if (step.do === 'click' && step.makes) {
        path = [...path, 'makes', 'name']
        params.bind(step.makes.name, '{' + step.makes.name + '}')
      }
    }
    for (const [key, number] of Object.entries(recording.readAfter ?? {})) {
      const read = readings[key]
      if (!read || !onPage(read) || read.path || number > steps.length ||
        !steps.slice(0, number).some(s => s.do === 'open' && sameTab(s, read))) {
        report(['readAfter', key], 'Read the open page at an existing step')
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
      }
    } else if (control) {
      if (control.number > steps.length) {
        report(['control', 'number'], 'Replace one of the steps, counting from 1')
      } else {
        const replaced = {
          ...recording, steps: steps.with(control.number - 1, control.step), control: undefined,
          readings: Object.fromEntries(Object.entries(readings).map(([key, read]) => [key, readInControl(read, control, 'with another step')])),
        }
        validateSequence(replaced, (at, message, remedy) =>
          report(['control', 'step'], message + ' (' + at.join('.') + ')', remedy), recipe, names)
      }
    }
  } catch (error) {
    if (error instanceof z.ZodError) {
      for (const issue of error.issues) report([...path, ...issue.path.map(String)], issue.message)
    } else if (error instanceof ReferenceError) report(path, error.message)
    else throw error
  }
}

function validateRecording(recording: Recording, report: Report, recipe?: Recipe, ids = new Set<string>()) {
  validateSequence(recording, report, recipe)
  const { checks, readings } = recording
  if (checks.every((c) => c.given)) report(['checks'], 'Check an effect as well as the setup')
  for (const [i, check] of checks.entries()) {
    const path = ['checks', i]
    if (ids.has(check.id)) report([...path, 'id'], 'Duplicate check “' + check.id + '”')
    ids.add(check.id)
    if (!Object.hasOwn(readings, check.reading)) {
      report([...path, 'reading'], 'Unknown reading “' + check.reading + '”')
      continue
    }
    const read = readings[check.reading]!
    if ('gone' in check) {
      if (!onPage(read)) report([...path, 'gone'], 'read' in read ? 'A reading of an extension has no surrounding page' : 'A step result has no surrounding page')
      else if (!read.in) {
        report([...path, 'gone'], 'Give its reading "in", the heading or record around it. For a message, read "all" and compare with []')
      }
    }
    // It has turned each number into text already, so another type would never fit.
    if ('kind' in check && check.kind && 'read' in read) report([...path, 'kind'], 'Leave out kind. What an extension reads is compared as text')
    if ('equals' in check && 'column' in read && read.column) {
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
}

function reportTo(ctx: z.RefinementCtx): Report {
  return (path, message, remedy) => ctx.addIssue({ code: 'custom', path, message: remedy ? message + '. ' + remedy : message })
}

function checkReferences(recipe?: Recipe) {
  return (value: Recording, ctx: z.RefinementCtx) => {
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
  const checks = new Set<string>()
  for (const [i, { expectation, recording }] of cases.entries()) {
    const path = ['cases', i, 'expectation']
    if (ids.has(expectation.id)) report([...path, 'id'], 'Duplicate expectation “' + expectation.id + '”')
    ids.add(expectation.id)
    for (const [j, { from }] of expectation.sources.entries()) {
      if (!earlier && (from === 'fix' || from === 'page' || (from === 'request' && !request?.trim()) || (from === 'message' && !message.trim()))) {
        report([...path, 'sources', j, 'from'], 'No ' + from + ' to quote')
      }
    }
    const at: Report = (at, message, remedy) => report(['cases', i, 'recording', ...at], message, remedy)
    if (recording.expectation !== expectation.id) at(['expectation'], 'Expected “' + expectation.id + '”')
    validateRecording(recording, at, recipe, checks)
    for (const [j, check] of recording.checks.entries()) {
      if (check.replaces) at(['checks', j, 'replaces'], 'Only a session can propose a replacement')
    }
  }
})
export type Asked = z.infer<typeof Asked>

export function parseAsked(text: string): Asked {
  return Asked.parse(parseData(text))
}

// JSON.parse keeps only the last occurrence. Check the keys in the original, valid JSON.
export function parseData(text: string): unknown {
  const input: unknown = JSON.parse(text)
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
