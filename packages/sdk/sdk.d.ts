/**
 * What an extension gets. It says what it offers, and vostride calls it when it is needed.
 * The variables of the app, such as `process.env.DATABASE_URL`, are only there in such a call.
 */
export interface ExtensionAPI {
  /**
   * Before the app starts, in each test and at its very first start. The app waits until you are done, ten seconds at most.
   * This is the place to listen on `port`. `check.json` leads a name such as `api.stripe.com` to you, for the app and for the browser of the test.
   * You always get plain HTTP, with the name in the `Host` header. Answer every request, or the app waits until the run is over.
   * For anything but HTTP it gives the app `{name.host}` and `{name.port}`.
   * You keep running until the test ends, also if it starts the app again.
   * `folder` is yours alone. Each test begins with what was in it after the very first start. `app.data` doesn’t exist yet at that start.
   */
  on(event: 'test_start', handler: (start: { port: number, folder: string, app: Pick<App, 'url' | 'data'> }) => unknown): void
  /**
   * After each run, also of an unfinished change, when the report is written and its tickets are open.
   * Only HTTP gets out, with `fetch` or a package, and only to the addresses of your keys.
   * Nothing from a test is left in your variables. Each call after a run has 30 seconds, and all of them together two minutes.
   */
  on(event: 'run_end', handler: (run: Run) => unknown): void

  /** Something that a test reads and compares. It changes nothing, because vostride asks until the value fits, also after an error. */
  registerReading<P extends Record<string, string> = {}>(name: string, reading: Reading<P>): void
  /** Something that a test does. vostride does it exactly once. */
  registerStep<P extends Record<string, string> = {}>(name: string, step: Step<P>): void
  /** A search for bugs with a program of your own. It runs once in each check, and vostride plays what it finds and decides. */
  registerSearch(name: string, search: Search): void
  /** Opens a ticket for a bug and closes it when the bug is gone. vostride decides when, and remembers which belongs to which. Each tracker has its own. */
  registerTracker<T extends Ticket>(tracker: Tracker<T>): void

  /**
   * A key, and the one address that it may go to: `api.linear.app`, or a whole one from a setting, such as `http://tracker.internal:8080`.
   * You get a stand-in for a header or the address of a request, never the key.
   * If the whole address is secret, as with a webhook of Slack: ``fetch(`https://hooks.slack.com/${key}`)``.
   */
  registerKey(name: string, address: string, description: string): string
  /** Something that each team fills in, in `.vostride/settings.json`. */
  registerSetting(name: string, description: string): string
}

export interface Reading<P extends Record<string, string> = {}> {
  /** An AI session picks it by this. Say what one gets, in which order, and what it doesn’t show. */
  description: string
  /** The inputs, each with a sentence that says what to put in. All are text, and none can be left out. */
  parameters?: P
  /** Open files and connections anew each time, because the app can have restarted. */
  execute(input: Record<keyof P, string>, test: Test): Answer | Promise<Answer>
}

export interface Step<P extends Record<string, string> = {}> {
  /** An AI session picks it by this. Say what happens, and what doesn’t. */
  description: string
  parameters?: P
  /** The step is done when this promise is. So wait for all that you start. */
  execute(input: Record<keyof P, string>, test: Test): Promise<unknown>
}

type Value = string | number | boolean | null
/**
 * One value, or a list of values or rows. A list says: this is everything. If you can’t find out, throw an error.
 * A test compares it as text, and `null` as an empty one. TypeScript lets a date or a list inside of a row pass, but vostride refuses it.
 */
export type Answer = Value | readonly Value[] | readonly object[]

export interface Test {
  /** Who does it: `visitor`, or one of `recipe.people` in `check.json`. For a step that doesn’t look at it, a case has to say `visitor`. */
  as: string
  app: App
}

export interface App {
  /** Such as `http://127.0.0.1:8080`. The address of a database is where the app has it from, such as `process.env.DATABASE_URL`. */
  url: string
  /**
   * The folder in which the app keeps its data, such as a SQLite file. It is the folder itself and no copy, so read briefly.
   * Each test begins with what was in it after the very first start.
   */
  data: string
  /** Runs a command in the folder of the app, gives back what it prints, and throws if it fails. */
  exec(command: string, ...args: string[]): Promise<string>
  /** All lines that the app and the commands of your steps have printed since the test began. */
  log(): Promise<string[]>
  /**
   * A `fetch` for `visitor` or one of the people, who is signed in at the first request. It keeps their cookies, and runs no JavaScript of a page.
   * Requests that you don’t wait for go out at the same time.
   */
  as(person: string): (path: string, init?: RequestInit) => Promise<Response>
}

/** Try the same things each time, also with random ones, so that everybody gets the same verdict. fast-check needs a `seed` for that. */
export interface Search {
  /** What it looks for, in one sentence for people. */
  description: string
  execute(change: Change): Promise<{
    /** How far it came and what it left out, such as “all 90 orders of three edits, only in the first list”, or why this change gave it nothing to do. It stands in the report. */
    tried: string
  }>
}

export interface Change {
  /** All changes in the code, as `git diff` shows them. */
  diff: string
  before: Build
  after: Build
  /** Hands in a bug. It counts from now on, also if the search fails later or runs out of time. One short way to each bug is enough. */
  found(bug: Case): void
  /** Is aborted after two minutes. What you do in the ten seconds after that still counts. */
  signal: AbortSignal
}

export interface Build {
  /** Its files, only to be read. */
  folder: string
  /**
   * Starts the app with the same fresh data each time, as often as you like, and also several at once if `check.json` says `{port}`.
   * With `hosts` there it runs one at a time. `await using` ends it. If a start takes seconds, start it once and use other data for each try.
   */
  start(): Promise<App & AsyncDisposable>
}

/** A short way to see a bug. Its steps, readings and checks are those of a case in `check.json`, where the whole looks different. */
export interface Case {
  /** The sentence that should hold, all of it and letter for letter, from the README or a skill. Or a rule of your own. */
  promise: string
  /** The title of the bug, however the checks fail: “The order doesn’t get exactly one parcel”, and not “The order gets two”. */
  ifBroken: string
  /** The last one makes the difference, unless another says `deciding: true`. Neither click of a double click can be deciding. */
  steps: CaseStep[]
  readings: Record<string, CaseReading>
  checks: CaseCheck[]
}

/** `tab` is a second page that the same person has open. */
type Who = { as: string, tab?: string }
/** Below this heading, in the entry with this name, or in the row of a table that has a cell with exactly this text. */
type Part = { in?: { heading?: string, record?: string } }
/** Put `when` on the later action. Without it the page settles before the next step. */
type Act = Who & { deciding?: true, result?: string, dialog?: 'accept' | 'dismiss', when?: 'at the same moment' | 'before the answer' }
type Control = Act & Part & { role: string, name: string }
/** In `path` and `text`, `{link}` stands for what the reading `link` of an extension finds right before the step. */
export type CaseStep =
  | Act & { do: 'open', path: string }
  | Act & { do: 'back' | 'reload' }
  | Act & { do: 'press', key: string }
  | Act & { do: 'scroll', y: number }
  | Control & { do: 'click', makes?: { name: string, key: string, where: Record<string, string> } }
  | Control & { do: 'check' | 'uncheck' }
  | Control & { do: 'type', text: string }
  | Control & { do: 'choose', option: string }
  /** Sends JSON, or the fields of a form with `form: true`, and follows no redirect. */
  | Who & { do: 'request', method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS', path: string, body?: unknown, form?: true, deciding?: true, result?: string, when?: 'at the same moment' }
  | Who & { do: 'wait', is: string, fail?: string, reading?: AppReading, row?: string, column?: string }
  /** `update` starts the new build with the data that the old one has left. */
  | { do: 'restart' | 'update', deciding?: true }
  /** A command that stands as code in a skill of the team. Only its numbers may be others. */
  | { do: 'run', command: string, deciding?: true, result?: string }
  /** A step of an extension, such as `jobs remind`. */
  | { as: string, do: `${string} ${string}`, with?: Record<string, string>, deciding?: true }

type Look = Who & { path?: string }
type AppReading =
  | Look & Part & { term: string }
  | Look & Part & { role: string, name?: string, all?: true, field?: 'clickable' }
  | Look & Part & { column: string | string[] }
  /** A table, and one in a file that a link on the page downloads. `header` gives the names of its columns. */
  | Look & Part & { column: string | string[], file: string, link: string }
  | Look & { header: true, in?: { heading: string }, file: string, link: string }
  | Look & { lines: true, in?: { heading: string } }
  /** What came of the step with this `result`. */
  | Who & { result: string, field: 'status' | 'loaded' | 'dialog' | 'scrollBefore' | 'scrollAfter' }
  | Who & { result: string, field: 'body', pointer?: string }
type CaseReading = AppReading
  /** What a command has printed. */
  | { as: 'visitor', result: string, field: 'output' }
  /** A reading of an extension, such as `jobs reminders`. Without `column` whole rows are compared. */
  | { as: string, read: `${string} ${string}`, with?: Record<string, string>, column?: string | string[] }

/**
 * As in a saved case, without an `id`. Use `given` for a prerequisite.
 * With `or`, exactly one of two readings from different people must match.
 */
type CaseCheck = { reading: string, or?: string, given?: true } & (
  | { equals: Expected, kind?: 'text' | 'number' | 'boolean', inOrder?: boolean }
  | { says: string }
  | { gone: true }
)
/** Write numbers, `true` and `false` as text. */
type Expected = string | null | Expected[] | { [name: string]: Expected }

export interface Run {
  /** More of them may come. */
  verdict: 'broken' | 'works' | 'could not check' | 'nothing to check'
  /** The message of the change. */
  message: string
  /** The commit that was checked. Missing, like `branch`, if something in it wasn’t committed yet. */
  commit?: string
  /** Its branch, such as `main`. Also missing for a pull request. */
  branch?: string
  /** What the change has broken. What was broken before stands only in the report. */
  bugs: Bug[]
  /** The whole report as text. For “could not check” it says why. */
  report: string
}

export interface Bug {
  /** A UUID. It stays the same as long as it is the same bug. If the bug is gone and comes back, it is a new one. */
  id: string
  /** One line. */
  title: string
  /** What was expected, what was found, and the steps to see it again, as Markdown. */
  text: string
  /** More of them may come. */
  kind: 'behavior' | 'accessibility' | 'start'
}

/** Add all that `close` needs, such as a number, because the settings can have changed by then. vostride keeps it as JSON. */
export interface Ticket {
  /** How the tracker calls it, such as `SHOP-12`. */
  name: string
  url: string
}

export interface Tracker<T extends Ticket> {
  /**
   * If the answer gets lost, vostride asks again after the next run. So first look for a ticket that has `bug.id` in its text.
   * Switch off what a package repeats by itself, such as `new Octokit({ auth, retry: { enabled: false } })`.
   */
  open(bug: Bug): Promise<T>
  /** Gets what `open` has returned, so write it below `open`. Throw if the ticket is still open, and vostride tries again after the next run. */
  close(ticket: T): Promise<void>
}

export {}
