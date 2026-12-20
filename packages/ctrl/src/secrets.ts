// The `[secret:*]` marker regex and template resolution guard against cache poisoning.

import { quotedName, webJson } from './printed-string.js'

export interface SecretTemplate {
  pattern: string
  name: string
}

export interface SecretFileMetadata {
  count: number
}

export class SecretConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SecretConfigError'
  }
}

export class MissingSecretError extends Error {
  constructor(name: string) {
    super(`Secret not found: ${name}`)
    this.name = 'MissingSecretError'
  }
}

const SECRET_NAME_RE = /^\w+$/
const SECRET_TEMPLATE_RE = /\{\{secret:(\w+)\}\}/g
const REDACTED_SECRET_MARKER_RE = /\[secret:\w+\]/

function assertSecretName(name: string): void {
  if (!SECRET_NAME_RE.test(name)) {
    throw new SecretConfigError(`Invalid secret name: ${name}`)
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// An ordered list, because an object would put integer-like names first.
function parseSecretEnvFile(content: string): Array<[string, string]> {
  const result = new Map<string, string>()
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eqIndex = line.indexOf('=')
    if (eqIndex === -1) continue
    const key = line.slice(0, eqIndex).trim()
    let value = line.slice(eqIndex + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    result.set(key, value)
  }
  return [...result]
}

// The concrete `SecretStore` satisfies this structurally; named apart to avoid a barrel collision.
export interface SecretResolver {
  get(name: string): string | undefined
  require(name: string): string
  has(name: string): boolean
  // The loop collects only names here; no secret value crosses the reader port.
  forEachSecret?(callback: (name: string, value: string) => void): void
}

/** Structural secret-redactor port — the concrete `SecretRedactor` satisfies it. */
export interface SecretRedactorPort {
  redactString(value: string): string
}

const WITHHELD = '[withheld]'

export function combineRedactors(
  redactors: ReadonlySet<SecretRedactorPort>,
): SecretRedactorPort | undefined {
  if (redactors.size <= 1) return redactors.values().next().value
  return {
    redactString(value) {
      // Mask the original each time. A prior substitution can hide part of a longer match.
      let echo: string | undefined
      for (const redactor of redactors) {
        const masked = redactor.redactString(value)
        if (masked === value) continue
        echo = echo === undefined || echo === masked ? masked : WITHHELD
      }
      return echo ?? value
    },
  }
}

export class SecretStore implements SecretResolver {
  private storage = new Map<string, string>()

  constructor(secrets: Record<string, string> | ReadonlyArray<readonly [string, string]> = {}) {
    for (const [name, value] of Array.isArray(secrets) ? secrets : Object.entries(secrets)) {
      this.set(name, value)
    }
  }

  static empty(): SecretStore {
    return new SecretStore()
  }

  static fromEnvContent(content: string): SecretStore {
    return new SecretStore(parseSecretEnvFile(content))
  }

  private set(name: string, value: string): void {
    assertSecretName(name)
    this.storage.set(name, value)
  }

  get(name: string): string | undefined {
    return this.storage.get(name)
  }

  require(name: string): string {
    const value = this.get(name)
    if (value === undefined) throw new MissingSecretError(name)
    return value
  }

  has(name: string): boolean {
    return this.storage.has(name)
  }

  count(): number {
    return this.storage.size
  }

  metadata(): SecretFileMetadata {
    return { count: this.count() }
  }

  forEachSecret(callback: (name: string, value: string) => void): void {
    for (const [name, value] of this.storage) {
      callback(name, value)
    }
  }

  without(names: ReadonlySet<string>): SecretStore {
    return new SecretStore([...this.storage].filter(([name]) => !names.has(name)))
  }
}

export function findSecretTemplates(text: string): SecretTemplate[] {
  const templates: SecretTemplate[] = []
  SECRET_TEMPLATE_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SECRET_TEMPLATE_RE.exec(text)) !== null) {
    templates.push({ pattern: match[0], name: match[1] })
  }
  return templates
}

// The value after `Basic `: base64 of the UTF-8 bytes of `user:password`.
export function basicAuthorizationValue(user: string, password: string): string {
  let binary = ''
  for (const byte of new TextEncoder().encode(`${user}:${password}`)) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

function resolveReferences(text: string, store: SecretResolver): string | undefined {
  let unresolved = false
  const pattern = new RegExp(SECRET_TEMPLATE_RE.source, 'g')
  const resolved = text.replace(pattern, (match, name: string) => {
    const value = store.get(name)
    if (value === undefined) unresolved = true
    return value ?? match
  })
  return unresolved ? undefined : resolved
}

// A Basic value is masked whenever its user or password references a secret, named after the
// password's first secret, else the user's.
export function basicAuthMaskEntries(
  remotes: readonly { basicAuth?: { user: string; password: string } }[],
  store: SecretResolver,
): Array<[string, string]> {
  const entries: Array<[string, string]> = []
  for (const { basicAuth } of remotes) {
    if (basicAuth === undefined) continue
    const [fromPassword] = findSecretTemplates(basicAuth.password)
    const [fromUser] = findSecretTemplates(basicAuth.user)
    const name = fromPassword?.name ?? fromUser?.name
    if (name === undefined) continue
    const user = resolveReferences(basicAuth.user, store)
    const password = resolveReferences(basicAuth.password, store)
    if (user === undefined || password === undefined) continue
    entries.push([name, basicAuthorizationValue(user, password)])
  }
  return entries
}

export function interpolateSecretTemplates(template: string, store: SecretStore): string {
  return template.replace(SECRET_TEMPLATE_RE, (match, name: string) => {
    const value = store.get(name)
    return value === undefined ? match : value
  })
}

export function resolveSecretTemplatesInValue<T>(value: T, store?: SecretResolver): T {
  if (!store) return value
  if (typeof value === 'string') {
    return value.replace(SECRET_TEMPLATE_RE, (_match, name: string) => store.require(name)) as T
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveSecretTemplatesInValue(item, store)) as T
  }
  if (isBufferLike(value)) {
    return value
  }
  if (typeof value === 'object' && value !== null) {
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[key] = resolveSecretTemplatesInValue(item, store)
    }
    return result as T
  }
  return value
}

export function redactSecretValue<T>(value: T, redactor?: SecretRedactorPort): T {
  if (!redactor) return value
  if (typeof value === 'string') {
    return redactor.redactString(value) as T
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecretValue(item, redactor)) as T
  }
  if (isBufferLike(value)) {
    return value
  }
  if (value instanceof Error) {
    const redacted = new Error(redactor.redactString(value.message))
    redacted.name = value.name
    redacted.stack = value.stack ? redactor.redactString(value.stack) : undefined
    return redacted as T
  }
  if (typeof value === 'object' && value !== null) {
    // fromEntries defines own properties, so a `__proto__` key survives instead of setting the prototype.
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(
      ([key, item]) => [key, redactSecretValue(item, redactor)],
    )) as T
  }
  return value
}

// A redacted `[secret:*]` marker invalidates a cached plan, so a redaction cannot poison it.
export function containsRedactedSecretMarker(value: unknown): boolean {
  if (typeof value === 'string') return REDACTED_SECRET_MARKER_RE.test(value)
  if (Array.isArray(value)) return value.some((item) => containsRedactedSecretMarker(item))
  if (isBufferLike(value)) return false
  if (typeof value === 'object' && value !== null) {
    return Object.values(value as Record<string, unknown>).some((item) => containsRedactedSecretMarker(item))
  }
  return false
}

const LITERAL_SECRET_MARKER_RE = /\[secret:(\w+)\]/

export function literalSecretMarkerRefusal(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const name = LITERAL_SECRET_MARKER_RE.exec(value)?.[1]
    return name === undefined
      ? undefined
      : `This action contains the masked placeholder [secret:${name}]; it would type the ` +
          `placeholder text. Use {{secret:${name}}} to type the secret.`
  }
  if (isBufferLike(value)) return undefined
  const items = Array.isArray(value)
    ? value
    : typeof value === 'object' && value !== null
      ? Object.values(value as Record<string, unknown>)
      : []
  for (const item of items) {
    const refusal = literalSecretMarkerRefusal(item)
    if (refusal !== undefined) return refusal
  }
  return undefined
}

function isBufferLike(value: unknown): value is Buffer {
  return typeof Buffer !== 'undefined' && Buffer.isBuffer(value)
}

function percentEncoded(value: string): string | undefined {
  try {
    return encodeURIComponent(value)
  } catch {
    // A lone surrogate has no percent-encoded form.
    return undefined
  }
}

// A percent-encoded value, a JSON body with and without percent-encoding, and the
// two bodies a tree prints for page text and names.
function encodedForms(value: string): string[] {
  const json = JSON.stringify(value).slice(1, -1)
  const forms = [
    percentEncoded(value),
    json,
    percentEncoded(json),
    webJson(value).slice(1, -1),
    quotedName(value).slice(1, -1),
  ]
  return [...new Set(forms)].filter(
    (form): form is string => form !== undefined && form !== value && /\S/.test(form),
  )
}

export class SecretRedactor implements SecretRedactorPort {
  private readonly pattern: RegExp
  private readonly valuePattern: RegExp | undefined
  private readonly nameByValue = new Map<string, string>()

  constructor(
    private readonly store: SecretStore,
    extras: ReadonlyArray<readonly [string, string]> = [],
  ) {
    const entries: Array<[string, string]> = []
    store.forEachSecret((name, value) => {
      if (value.length === 0) return
      entries.push([name, value])
      for (const form of encodedForms(value)) entries.push([name, form])
    })
    for (const [name, value] of extras) {
      if (value.length === 0) continue
      entries.push([name, value])
      for (const form of encodedForms(value)) entries.push([name, form])
    }
    entries.sort((a, b) => b[1].length - a[1].length)
    for (const [name, value] of entries) {
      if (!this.nameByValue.has(value)) this.nameByValue.set(value, name)
    }
    const values = [...this.nameByValue.keys()].map(escapeRegExp)
    const alternatives = [
      String.raw`\{\{secret:(\w+)\}\}`,
      String.raw`(\[secret:(\w+)\])`,
      ...values,
    ]
    this.pattern = new RegExp(alternatives.join('|'), 'g')
    this.valuePattern = values.length > 0 ? new RegExp(values.join('|'), 'g') : undefined
  }

  redactString(value: string): string {
    return value.replace(
      this.pattern,
      (
        match: string,
        templateName: string | undefined,
        marker: string | undefined,
        markerName: string | undefined,
      ) => {
        const name = templateName ?? markerName
        if (name !== undefined && !this.store.has(name)) {
          const maskedName = this.maskValues(name)
          if (maskedName !== name) return `[secret:${maskedName}]`
        }
        if (templateName !== undefined) return `[secret:${templateName}]`
        if (marker !== undefined) return marker
        return `[secret:${this.nameByValue.get(match)}]`
      },
    )
  }

  private maskValues(text: string): string {
    if (this.valuePattern === undefined) return text
    return text.replace(this.valuePattern, (match) => `[secret:${this.nameByValue.get(match)}]`)
  }

  redactValue(value: unknown): unknown {
    if (typeof value === 'string') {
      return this.redactString(value)
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.redactValue(item))
    }
    if (isBufferLike(value)) {
      return value
    }
    if (value instanceof Error) {
      return {
        name: value.name,
        message: this.redactString(value.message),
        stack: value.stack ? this.redactString(value.stack) : undefined,
      }
    }
    if (typeof value === 'object' && value !== null) {
      const result: Record<string, unknown> = {}
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        result[key] = this.redactValue(item)
      }
      return result
    }
    return value
  }
}

export type MaskExtra = readonly [name: string, value: string]

export function pluginMaskName(entry: string): string {
  return `PLUGIN_${entry.toUpperCase().replace(/\W/g, '_')}`
}

// A run's or session's redactor. Values handed over while it runs, such as a plugin's answer mask,
// are masked from the moment they are added; a declared secret keeps its own name.
export class RunSecretRedactor extends SecretRedactor {
  private readonly declared: SecretStore
  private readonly extras: MaskExtra[]
  private generation = 0
  private widened: { generation: number; redactor: SecretRedactor } | undefined

  constructor(store: SecretStore, extras: readonly MaskExtra[] = []) {
    super(store, extras)
    this.declared = store
    this.extras = [...extras]
  }

  addMaskExtras(entries: readonly MaskExtra[]): void {
    const added = entries.filter(([, value]) => value.length > 0)
    if (added.length === 0) return
    this.extras.push(...added)
    this.generation += 1
  }

  override redactString(value: string): string {
    if (this.generation === 0) return super.redactString(value)
    if (this.widened?.generation !== this.generation) {
      this.widened = {
        generation: this.generation,
        redactor: new SecretRedactor(this.declared, this.extras),
      }
    }
    return this.widened.redactor.redactString(value)
  }
}
