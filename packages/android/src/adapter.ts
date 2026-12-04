import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AppiumServer } from '@vostride/agent-qa-appium-runtime'
import { startAppiumServer } from '@vostride/agent-qa-appium-runtime'
import type {
  ActionsFor,
  ActionResult,
  ConsoleLogEntry,
  FreshAttemptHooks,
  FreshAttemptResult,
  PlatformAdapter,
  LiveStreamCapability,
  PlatformConfig,
  RecordingCapability,
  RemoteDeviceConfig,
  RemoteHeartbeat,
  RemoteLease,
  RemoteLeaseEnded,
  RemotePlaceEvidence,
} from '@vostride/agent-qa-ctrl/adapter'
import {
  assertNever,
  createRemoteHeartbeat,
  createSnapshotLiveStream,
  isPluginRemote,
  REMOTE_RELEASE_BOUND_MS,
  RemoteRefusalError,
} from '@vostride/agent-qa-ctrl/adapter'
import type {
  AppRegistryEntry,
  Direction,
  FillRefusalMeta,
  FillSubmitMeta,
  FillVerdictMeta,
  InterimNode,
  ScrollPrimitives,
  ShellActionMeta,
  SwipeSignal,
} from '@vostride/agent-qa-ctrl'
import {
  buildScreenState,
  compareFillReread,
  resolveAppName,
  runDirectionScroll,
  runToEndScroll,
  runUntilVisibleLoop,
} from '@vostride/agent-qa-ctrl'
import type { ElementLabels, ElementState, Ref, ScreenState } from '@vostride/agent-qa-schema'
import { formatRemoteOrigin, remoteOrigin } from '@vostride/agent-qa-schema'
import {
  KEY_MAP,
  MobileElementResolver,
  MobileSetupError,
  WEBVIEW_SCROLLERS_SCRIPT,
  buildRefEntries,
  classifyCommandFailure,
  computeFingerPositions,
  computePinch,
  computeSwipe,
  deriveMobileScroll,
  isUnknownCommandError,
  parseMobileSource,
  parseWebViewScrollers,
  remoteDeviceLostSentence,
  scrubDeviceEndpoint,
  warnIfOutOfBounds,
  webViewSwipeSignal,
} from '@vostride/agent-qa-core'
import type { IdentifiedScrollOffsets, MobileRefMap } from '@vostride/agent-qa-core'
import { browserModeName, createAndroidSession, createPluginAndroidSession } from './session.js'
import type { AndroidAdapterConfig, AndroidAdapterOptions } from './types.js'

const ANDROID_FILLABLE_ROLES = new Set(['textbox', 'searchbox', 'edittext', 'combobox'])

// UiAutomator2 refuses getAttribute for showing-hint and multiline, so XPath reads them.
const FOCUSED_XPATH = '//*[@focused="true"]'
const FOCUSED_HINT_XPATH = '//*[@focused="true" and @showing-hint="true"]'
const FOCUSED_MULTILINE_XPATH = '//*[@focused="true" and @multiline="true"]'
const FOCUSED_SINGLE_LINE_XPATH = '//*[@focused="true" and @multiline="false"]'
// The focused node's `bounds` must lie within the ref's, within iOS's `RECT_TOLERANCE`.
const FOCUS_BOUNDS_TOLERANCE = 1
const ANDROID_BOUNDS_RE = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/
const ENTER_KEYCODE = 66
const CTRL_A = { keycode: 29, metastate: 0x1000 }
const DEL_KEYCODE = 67
const MULTI_LINE_SUBMIT_NOTICE =
  'submit not sent: Return would add a new line in this multi-line field; tap its send or submit control'
const LINE_BREAK_RE = /[\r\n]/
// The fixed @appium/base-driver text for a refused insecure feature.
const ADB_SHELL_REFUSAL = "Potentially insecure feature 'adb_shell' has not been enabled"

// WebView page scripts only probe focus and read the value; they never write to the page.
const WEB_FOCUS_PROBE_SCRIPT =
  'var a = document.activeElement;'
  + 'var hit = document.elementFromPoint(arguments[0], arguments[1]);'
  + 'if (!a) {'
  + ' return { editable: false, matches: false, multiline: false, secure: false, value: null };'
  + '}'
  + 'var tag = a.tagName;'
  + 'var type = tag === "INPUT" ? String(a.type || "text").toLowerCase() : "";'
  + 'var textual = ["text", "search", "email", "url", "tel", "password", "number"]'
  + '.indexOf(type) >= 0;'
  + 'var field = (tag === "INPUT" && textual) || tag === "TEXTAREA";'
  + 'var rich = !field && a.isContentEditable === true;'
  + 'var v = field ? a.value : (rich ? a.innerText : null);'
  + 'return {'
  + ' editable: (field && !a.readOnly && !a.disabled) || rich,'
  + ' matches: !!hit && (a === hit || a.contains(hit)),'
  + ' multiline: tag === "TEXTAREA" || rich,'
  + ' secure: type === "password",'
  + ' value: typeof v === "string" ? v : null'
  + '};'
// Chromium moves focus a moment after the tap, so the probe is polled before the path refuses.
const WEB_FOCUS_POLLS = 3
const WEB_FOCUS_POLL_MS = 300
const WEB_FIELD_VALUE_SCRIPT =
  'var a = document.activeElement;'
  + 'if (!a) { return null; }'
  + 'var v = (a.tagName === "INPUT" || a.tagName === "TEXTAREA") ? a.value'
  + ' : (a.isContentEditable ? a.innerText : null);'
  + 'return typeof v === "string" ? v : null;'
const ANDROID_NATIVE_SELECT_ROLES = new Set(['combobox', 'spinbutton', 'listbox', 'list'])
const ANDROID_NATIVE_SELECT_TYPES = new Set([
  'android.widget.Spinner',
  'android.widget.NumberPicker',
  'android.widget.DatePicker',
  'android.widget.TimePicker',
  'android.widget.ListView',
  'androidx.recyclerview.widget.RecyclerView',
])

type TouchDriver = Pick<WebdriverIO.Browser, 'releaseActions'>

// The touch has run once perform resolves; a server that does not know the release has none to do.
async function releaseTouch(driver: TouchDriver): Promise<void> {
  try {
    await driver.releaseActions()
  } catch (error) {
    if (!isUnknownCommandError(error)) throw error
  }
}

async function performTouch(
  driver: TouchDriver,
  chain: { perform: (skipRelease?: boolean) => Promise<void> },
): Promise<void> {
  await chain.perform(true)
  await releaseTouch(driver)
}

async function performTouches(
  driver: TouchDriver & Pick<WebdriverIO.Browser, 'performActions'>,
  chains: ReadonlyArray<{ toJSON: () => unknown }>,
): Promise<void> {
  await driver.performActions(
    chains.map((chain) => chain.toJSON()) as Parameters<WebdriverIO.Browser['performActions']>[0],
  )
  await releaseTouch(driver)
}

function remoteOriginText(url: string): string {
  const origin = remoteOrigin(url)
  return origin ? formatRemoteOrigin(origin) : 'invalid url'
}

// A healthy server's delete may take longer than a signal's release, but far less than a command.
const CLEANUP_RELEASE_BOUND_MS = 10 * REMOTE_RELEASE_BOUND_MS

type FreshAttemptOutcome = Extract<FreshAttemptResult, { ok: false }>['outcome']

function appSessionUnavailable(
  reason: string,
  remote?: FreshAttemptOutcome['remote'],
): FreshAttemptResult {
  return {
    ok: false,
    outcome: {
      cause: 'session-unavailable',
      message: `No app session could be started for this attempt. ${reason}`,
      ...(remote === undefined ? {} : { remote }),
    },
  }
}

function withinBound(work: Promise<unknown>, boundMs: number): Promise<void> {
  return new Promise<void>((settled) => {
    const timer = setTimeout(settled, boundMs)
    timer.unref?.()
    const done = (): void => {
      clearTimeout(timer)
      settled()
    }
    work.then(done, done)
  })
}

const LOGCAT_REGEX = /^(\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2}\.\d{3})\s+(\d+)\s+(\d+)\s+([VDIWEF])\s+(.+?)\s*:\s+(.*)/

const ANDROID_LEVEL_MAP: Record<string, string> = {
  V: 'debug',
  D: 'debug',
  I: 'info',
  W: 'warn',
  E: 'error',
  F: 'error',
}

function firstNonEmpty(...values: Array<string | null | undefined>): string | undefined {
  for (const value of values) {
    const trimmed = typeof value === 'string' ? value.trim() : ''
    if (trimmed) return trimmed
  }
  return undefined
}

type TextBox = {
  coordinates: { x: number; y: number }
  boundingBox: { x: number; y: number; width: number; height: number }
}

type FocusedField = {
  getText: () => Promise<string>
  getAttribute: (name: string) => Promise<string | null>
  setValue: (value: string) => Promise<void>
  addValue: (value: string) => Promise<void>
  clearValue: () => Promise<void>
}

type WebFocus = {
  editable: boolean
  matches: boolean
  multiline: boolean
  secure: boolean
  value?: string
}

type InputPath = NonNullable<FillVerdictMeta['path']>

const INPUT_FAILED: FillSubmitMeta = { sent: false, outcome: 'not-sent', reason: 'input-failed' }

type FieldKind = 'single-line' | 'multi-line' | 'unknown'

// Android InputType: the low nibble is the class (1 = text); 0x20000 is TYPE_TEXT_FLAG_MULTI_LINE.
function fieldKindOf(refData: MobileRefMap[string] | undefined): FieldKind {
  const inputType = refData?.inputType
  if (inputType === undefined || (inputType & 0xf) === 0) return 'unknown'
  if ((inputType & 0xf) === 1 && (inputType & 0x20000) !== 0) return 'multi-line'
  return 'single-line'
}

type Rect = { x: number; y: number; width: number; height: number }

type FocusVerdict = 'target' | 'elsewhere' | 'moved'

function webFocusEvidence(focus: WebFocus): 'no-keyboard-focus' | 'focus-elsewhere' {
  return focus.editable ? 'focus-elsewhere' : 'no-keyboard-focus'
}

function parseBoundsAttr(value: unknown): Rect | undefined {
  if (typeof value !== 'string') return undefined
  const match = ANDROID_BOUNDS_RE.exec(value.trim())
  if (!match) return undefined
  const [left, top, right, bottom] = match.slice(1).map(Number) as [number, number, number, number]
  return { x: left, y: top, width: right - left, height: bottom - top }
}

function rectWithin(inner: Rect, outer: Rect): boolean {
  return inner.x >= outer.x - FOCUS_BOUNDS_TOLERANCE
    && inner.y >= outer.y - FOCUS_BOUNDS_TOLERANCE
    && inner.x + inner.width <= outer.x + outer.width + FOCUS_BOUNDS_TOLERANCE
    && inner.y + inner.height <= outer.y + outer.height + FOCUS_BOUNDS_TOLERANCE
}

function firstErrorLine(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return message.split('\n')[0]!.trim()
}

function isShellRefusal(err: unknown): boolean {
  return (err instanceof Error ? err.message : String(err)).includes(ADB_SHELL_REFUSAL)
}

function isAndroidWebContextName(context: string): boolean {
  const normalized = context.toUpperCase()
  return normalized.includes('CHROMIUM') || normalized.includes('WEBVIEW')
}

function isTargetWebContext(context: string, appPackage: string | null, explicitBrowserMode: boolean): boolean {
  if (explicitBrowserMode) return isAndroidWebContextName(context)
  if (!appPackage) return false
  return context.toLowerCase().includes(appPackage.toLowerCase())
}

function isAndroidNativeSelectTarget(refData: MobileRefMap[string] | undefined): boolean {
  const role = refData?.role?.toLowerCase()
  return Boolean(
    (role && ANDROID_NATIVE_SELECT_ROLES.has(role))
    || (refData?.nativeType && ANDROID_NATIVE_SELECT_TYPES.has(refData.nativeType))
  )
}

// Backslashes escape first, then quotes, so text never leaves the `textContains` literal.
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/
function escapeUiSelectorText(value: string): string {
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Error(
      `scroll target contains a control character and cannot be used as a UiAutomator selector — provide a plain-text target for untilVisible.`,
    )
  }
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/** Scroll intent (reveal content toward `direction`) maps to the OPPOSITE finger swipe. */
function fingerDirectionFor(scroll: Direction): 'up' | 'down' | 'left' | 'right' {
  switch (scroll) {
    case 'up':
      return 'down'
    case 'down':
      return 'up'
    case 'left':
      return 'right'
    case 'right':
      return 'left'
  }
}

function androidUiSelectorText(value: string): string {
  return `android=new UiSelector().text(${JSON.stringify(value)})`
}

function androidUiSelectorDescription(value: string): string {
  return `android=new UiSelector().description(${JSON.stringify(value)})`
}

async function findAndroidNativeOption(
  driver: WebdriverIO.Browser,
  value: string,
): Promise<{ element: any; matchedValue: string; matchStrategy: 'text' | 'description' } | null> {
  for (const [selector, matchStrategy] of [
    [androidUiSelectorText(value), 'text'],
    [androidUiSelectorDescription(value), 'description'],
  ] as const) {
    try {
      const element = await driver.$(selector)
      if (await element.isExisting()) {
        return { element, matchedValue: value, matchStrategy }
      }
    } catch {
      // Try the next exact selector.
    }
  }
  return null
}

function parseLogcatLine(message: string, timestamp: number, appPid: string | null): ConsoleLogEntry | null {
  const match = message.match(LOGCAT_REGEX)
  if (!match) return null
  const [, , , pid, , levelChar, tag, text] = match
  if (appPid && pid !== appPid) return null
  return {
    level: ANDROID_LEVEL_MAP[levelChar] ?? 'debug',
    text: `[${tag.trim()}] ${text.trim()}`,
    timestamp,
  }
}

// A string, because it runs in the page and the Node tsconfig has no DOM lib.
const WEB_OBSERVER_SCRIPT = `
return (function() {
  var TAG_ROLES = {
    A: 'link', BUTTON: 'button', INPUT: 'textbox', TEXTAREA: 'textbox',
    SELECT: 'combobox', H1: 'heading', H2: 'heading', H3: 'heading',
    H4: 'heading', H5: 'heading', H6: 'heading', IMG: 'image'
  };

  var doc = document;
  var vw = window.innerWidth;
  var vh = window.innerHeight;
  var active = doc.activeElement;

  var all = doc.querySelectorAll(
    'a, button, input, textarea, select, h1, h2, h3, h4, h5, h6, img[alt], [role], [contenteditable]:not([contenteditable="false"])'
  );

  var nodes = [];
  var includedEls = [];
  var seen = {};
  var CAPTION_TYPES = { submit: true, button: true, reset: true };
  var VALUELESS_TYPES = {
    password: true, checkbox: true, radio: true, submit: true, button: true, reset: true,
    image: true, file: true, hidden: true, range: true, color: true
  };

  function textOf(node) {
    return node ? (node.textContent || '').trim() : '';
  }

  // A field is named by its label, not its value; a wrapping label drops the field's own text.
  function labelText(el, label) {
    var text = label.textContent || '';
    var own = el.textContent || '';
    if (own && label.contains(el)) text = text.replace(own, '');
    return text.trim();
  }

  function fieldName(el, tag) {
    var ids = (el.getAttribute('aria-labelledby') || '').split(' ');
    var parts = [];
    for (var j = 0; j < ids.length; j++) {
      var part = ids[j] ? textOf(doc.getElementById(ids[j])) : '';
      if (part) parts.push(part);
    }
    if (parts.length > 0) return parts.join(' ');
    var label = el.labels && el.labels.length > 0 ? labelText(el, el.labels[0]) : '';
    if (label) return label;
    var hint = el.getAttribute('placeholder') || el.getAttribute('title');
    if (hint) return hint;
    if (tag === 'INPUT' && CAPTION_TYPES[String(el.type).toLowerCase()]) return el.value || '';
    return '';
  }

  // The nearest included ancestor: structural and skipped nodes collapse, as on mobile and web.
  function nearestAncestorIndex(el) {
    var p = el.parentElement;
    while (p) {
      var idx = includedEls.indexOf(p);
      if (idx !== -1) return idx;
      p = p.parentElement;
    }
    return undefined;
  }

  for (var i = 0; i < all.length; i++) {
    var el = all[i];
    var rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;

    var style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') continue;

    var tag = el.tagName;
    // Only the outermost content-editable element is an editor; its descendants are ordinary nodes.
    var host = el.isContentEditable === true
      && !(el.parentElement && el.parentElement.isContentEditable === true);
    var ariaRole = el.getAttribute('role');
    var role = (ariaRole || TAG_ROLES[tag] || (host ? 'textbox' : '')).toLowerCase();
    if (!role) continue;

    var field = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    var editable = field || host;
    var textual = role === 'textbox' || role === 'searchbox' || role === 'combobox';
    var name = '';
    var ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel) {
      name = ariaLabel;
    } else if (tag === 'IMG') {
      name = el.alt || '';
    } else if (editable || textual) {
      name = fieldName(el, tag) || el.getAttribute('aria-placeholder') || '';
    } else {
      name = (el.textContent || '').trim();
    }

    name = name.slice(0, 100).replace(/[\\n\\r]+/g, ' ').trim();
    if (!name && !editable && !textual) continue;

    if (!editable && !textual) {
      var key = role + ':' + name;
      if (seen[key]) continue;
      seen[key] = true;
    }

    var bounds = {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    };

    // Real DOM state signals only; the builder derives every default.
    var state = {};
    var disabled = el.disabled === true
      || el.hasAttribute('disabled')
      || el.getAttribute('aria-disabled') === 'true';
    state.enabled = !disabled;
    state.focused = el === active;
    if (bounds.y + bounds.height < 0 || bounds.y > vh) state.visible = false;
    if (tag === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
      state.checked = el.checked === true;
    }

    var labels = {};
    var testId = el.getAttribute('data-testid');
    if (testId) labels.testId = testId;
    if (ariaLabel) labels.ariaLabel = ariaLabel;
    var placeholder = el.getAttribute('placeholder');
    if (placeholder) labels.placeholder = placeholder;
    var title = el.getAttribute('title');
    if (title) labels.title = title;

    var attributes = {};
    if (el.type) attributes.type = String(el.type);

    var parentIndex = nearestAncestorIndex(el);

    // What a field or an editor holds is its value, never its name; a password has no value here.
    var observedValue = undefined;
    var textEntry = tag === 'TEXTAREA' || (tag === 'INPUT' && !VALUELESS_TYPES[String(el.type).toLowerCase()]);
    if (textEntry && el.value) {
      observedValue = String(el.value).slice(0, 200);
    } else if (tag === 'SELECT') {
      var option = el.options && el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
      var optionText = option ? String(option.text || '').trim().slice(0, 200) : '';
      if (optionText) observedValue = optionText;
    } else if (host || (textual && !field)) {
      var held = textOf(el).replace(/[\\n\\r]+/g, ' ').slice(0, 200).trim();
      if (held) observedValue = held;
    }

    var record = {
      role: role,
      name: name,
      value: observedValue,
      bounds: bounds,
      state: state,
      labels: labels,
      attributes: attributes
    };
    if (parentIndex !== undefined) record.parentIndex = parentIndex;

    nodes.push(record);
    includedEls.push(el);
  }

  var docEl = doc.documentElement;
  return {
    nodes: nodes,
    viewport: { width: vw, height: vh },
    scroll: {
      offsetX: window.scrollX,
      offsetY: window.scrollY,
      contentWidth: docEl.scrollWidth,
      contentHeight: docEl.scrollHeight
    },
    url: location.href
  };
})();
`

// `driver.execute` results are untrusted; a record without a string role is dropped, not thrown.
function coerceWebInterimNode(value: unknown): InterimNode | null {
  if (!value || typeof value !== 'object') return null
  const v = value as Record<string, unknown>
  const role = coerceString(v.role)
  if (!role) return null

  const node: InterimNode = { role: role.toLowerCase(), attributes: coerceStringBag(v.attributes) }
  const name = coerceString(v.name)
  if (name) node.name = name
  const fieldValue = coerceString(v.value)
  if (fieldValue) node.value = fieldValue
  if (typeof v.parentIndex === 'number' && Number.isInteger(v.parentIndex) && v.parentIndex >= 0) {
    node.parentIndex = v.parentIndex
  }
  const bounds = coerceWebBounds(v.bounds)
  if (bounds) node.bounds = bounds
  const state = coerceWebState(v.state)
  if (state) node.state = state
  const labels = coerceWebLabels(v.labels)
  if (labels) node.labels = labels
  return node
}

function coerceString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function coerceStringBag(value: unknown): Record<string, string> {
  const bag: Record<string, string> = {}
  if (!value || typeof value !== 'object') return bag
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string') bag[k] = v
    else if (typeof v === 'number' || typeof v === 'boolean') bag[k] = String(v)
  }
  return bag
}

function coerceWebBounds(value: unknown): { x: number; y: number; width: number; height: number } | undefined {
  if (!value || typeof value !== 'object') return undefined
  const v = value as Record<string, unknown>
  const { x, y, width, height } = v
  if (
    typeof x === 'number' && Number.isFinite(x) &&
    typeof y === 'number' && Number.isFinite(y) &&
    typeof width === 'number' && Number.isFinite(width) &&
    typeof height === 'number' && Number.isFinite(height)
  ) {
    return { x, y, width, height }
  }
  return undefined
}

function coerceWebState(value: unknown): Partial<ElementState> | undefined {
  if (!value || typeof value !== 'object') return undefined
  const v = value as Record<string, unknown>
  const state: Partial<ElementState> = {}
  if (typeof v.enabled === 'boolean') state.enabled = v.enabled
  if (typeof v.focused === 'boolean') state.focused = v.focused
  if (typeof v.visible === 'boolean') state.visible = v.visible
  if (typeof v.checked === 'boolean') state.checked = v.checked
  if (typeof v.selected === 'boolean') state.selected = v.selected
  return Object.keys(state).length > 0 ? state : undefined
}

function coerceWebLabels(value: unknown): ElementLabels | undefined {
  if (!value || typeof value !== 'object') return undefined
  const v = value as Record<string, unknown>
  const labels: ElementLabels = {}
  const testId = coerceString(v.testId)
  if (testId) labels.testId = testId
  const ariaLabel = coerceString(v.ariaLabel)
  if (ariaLabel) labels.ariaLabel = ariaLabel
  const placeholder = coerceString(v.placeholder)
  if (placeholder) labels.placeholder = placeholder
  const title = coerceString(v.title)
  if (title) labels.title = title
  return Object.keys(labels).length > 0 ? labels : undefined
}

function coerceViewport(
  value: unknown,
  fallback: { width: number; height: number },
): { width: number; height: number } {
  if (value && typeof value === 'object') {
    const v = value as Record<string, unknown>
    const width = typeof v.width === 'number' && Number.isFinite(v.width) ? v.width : fallback.width
    const height = typeof v.height === 'number' && Number.isFinite(v.height) ? v.height : fallback.height
    return { width, height }
  }
  return fallback
}

function coerceWebScroll(
  value: unknown,
  viewport: { width: number; height: number },
): { offsetX: number; offsetY: number; contentWidth: number; contentHeight: number } {
  const num = (x: unknown, fb: number): number => (typeof x === 'number' && Number.isFinite(x) ? x : fb)
  if (value && typeof value === 'object') {
    const v = value as Record<string, unknown>
    return {
      offsetX: num(v.offsetX, 0),
      offsetY: num(v.offsetY, 0),
      contentWidth: num(v.contentWidth, viewport.width),
      contentHeight: num(v.contentHeight, viewport.height),
    }
  }
  return { offsetX: 0, offsetY: 0, contentWidth: viewport.width, contentHeight: viewport.height }
}

// A gesture starting in a system gesture zone moves nothing, so keep to the middle 60% of the axis.
function gestureArea(
  bounds: { x: number; y: number; width: number; height: number },
  direction: Direction,
  viewport: { width: number; height: number },
): { x: number; y: number; width: number; height: number } {
  const vertical = direction === 'up' || direction === 'down'
  const length = vertical ? viewport.height : viewport.width
  const start = vertical ? bounds.y : bounds.x
  const end = start + (vertical ? bounds.height : bounds.width)
  const from = Math.max(start, Math.round(length * 0.2))
  const to = Math.min(end, Math.round(length * 0.8))
  if (to - from < 1) return bounds
  return vertical
    ? { ...bounds, y: from, height: to - from }
    : { ...bounds, x: from, width: to - from }
}

export class AndroidPlatformAdapter implements PlatformAdapter<'android'> {
  readonly platform = 'android' as const

  constructor(private readonly options: AndroidAdapterOptions = {}) {}

  private driver: WebdriverIO.Browser | null = null
  private lastRefs: MobileRefMap = {}
  private config: AndroidAdapterConfig | null = null
  // Tracks the active web context name (e.g. 'CHROMIUM', 'WEBVIEW_...').
  // null means last observation was native-only.
  private activeWebContext: string | null = null
  // Cached so we skip redundant switchContext round-trips.
  private currentContext: string | null = null
  private recordingCapability: RecordingCapability | undefined
  private liveStreamCapability: LiveStreamCapability | undefined
  private consoleLogs: ConsoleLogEntry[] = []
  private consoleDrainIndex = 0
  private captureConsole = true
  private appPackage: string | null = null
  private appPid: string | null = null
  // Enumerated once per session; `null` is not yet enumerated or retryable; reset in `cleanup()`.
  private appRegistry: AppRegistryEntry[] | null = null
  private remote: RemoteDeviceConfig | undefined
  private startedAppium: AppiumServer | undefined
  private deviceName = 'android'
  private place: RemotePlaceEvidence | undefined
  private heartbeat: RemoteHeartbeat | undefined
  private unregisterRelease: (() => void) | undefined
  private released: Promise<void> | undefined
  // Set by the first command a remote leaves unanswered or ends; nothing is sent again after it.
  private disconnectKind: 'lost' | 'ended' | undefined
  private disconnectError: unknown
  private lease: RemoteLease | undefined
  private releaseLease: (() => Promise<void>) | undefined
  private unwatchLease: (() => void) | undefined
  // Set when the plugin that leased this session stopped under the test.
  private leaseEnded: RemoteLeaseEnded | undefined
  private link: string | undefined

  async setup(config: PlatformConfig): Promise<void> {
    try {
      await this.openSession(config)
    } catch (error) {
      await this.stopStartedAppium()
      throw error
    }
  }

  private async openSession(config: PlatformConfig): Promise<void> {
    this.config = config as AndroidAdapterConfig
    this.captureConsole = config.logCapture?.console !== false
    this.appPackage = this.config.appPackage ?? null
    this.deviceName = config.device?.name ?? 'android'
    this.disconnectKind = undefined
    this.disconnectError = undefined
    this.released = undefined
    this.leaseEnded = undefined
    this.link = undefined
    this.remote = undefined

    const sessionOptions = {
      connectionSecrets: this.options.connectionSecrets,
      secretsFile: this.options.secretsFile,
      refusalMemory: this.options.refusalMemory,
      mask: this.options.mask,
      commandBoundMs: this.options.timing?.commandBoundMs,
    }
    const configured = config.device?.remote
    if (configured !== undefined && isPluginRemote(configured)) {
      const leased = await createPluginAndroidSession(this.config, configured, {
        ...sessionOptions,
        pluginSessions: this.options.pluginSessions,
      })
      this.driver = leased.driver
      this.remote = leased.remote
      this.lease = leased.lease
      this.releaseLease = leased.release
    } else if (configured === undefined && this.config.appiumUrl === undefined) {
      this.startedAppium = await this.startAppium(config.device?.name)
      this.driver = await createAndroidSession(
        { ...this.config, appiumUrl: this.startedAppium.url },
        sessionOptions,
      )
    } else {
      this.remote = configured
      this.driver = await createAndroidSession(this.config, sessionOptions)
    }
    const remote = this.remote
    if (remote === undefined) {
      this.place = { place: 'here' }
      return this.prepareSession(config)
    }
    await this.openedRemote(this.driver, remote)
    try {
      await this.prepareSession(config)
    } catch (error) {
      throw this.withoutEndpoint(error)
    }
    this.heartbeat?.start()
  }

  private async prepareSession(config: PlatformConfig): Promise<void> {
    if (!this.driver || !this.config) return
    const appPackage = this.appPackage
    if (appPackage && !browserModeName(this.config)) {
      let state: number | undefined
      try {
        state = await this.driver.queryAppState(appPackage)
      } catch {
        // The typed call's route is deprecated in Appium 3; the mobile command outlives it.
        try {
          const answer = await this.driver.execute('mobile: queryAppState', { appId: appPackage })
          if (typeof answer === 'number') state = answer
        } catch {
          state = undefined
        }
      }
      // Activating a foreground app clears a deep link above a singleTask launcher.
      if (state !== 4) {
        try {
          await this.driver.activateApp(appPackage)
        } catch (err) {
          throw new MobileSetupError({
            category: 'app-launch',
            message: `Failed to launch Android app "${appPackage}": ${err instanceof Error ? err.message : String(err)}`,
            platform: 'android',
            deviceName: config.device?.name,
            appId: appPackage,
            cause: err,
          })
        }
      }
    }

    // Resolve app PID for logcat filtering only when explicitly enabled. Appium
    // 3 blocks mobile: shell unless the server is started with adb_shell enabled.
    if (process.env.AGENT_QA_ANDROID_USE_MOBILE_SHELL === '1' && this.appPackage && this.driver) {
      try {
        const result = String(await this.driver.execute('mobile: shell', { command: 'pidof', args: [this.appPackage] }))
        const pid = result?.trim()
        if (pid && /^\d+$/.test(pid)) this.appPid = pid
      } catch {
        // mobile shell may be disabled — logs will be unfiltered
      }
    }

  }

  private async startAppium(deviceName: string | undefined): Promise<AppiumServer> {
    try {
      return await (this.options.startAppium ?? startAppiumServer)()
    } catch (error) {
      throw new MobileSetupError({
        category: 'appium-startup',
        message: `Could not start Appium: ${error instanceof Error ? error.message : String(error)}`,
        platform: 'android',
        deviceName,
        cause: error,
      })
    }
  }

  private async stopStartedAppium(): Promise<void> {
    const appium = this.startedAppium
    this.startedAppium = undefined
    await appium?.stop()
  }

  async cleanup(): Promise<void> {
    try { await this.recordingCapability?.stop() } catch { /* best-effort */ }
    this.recordingCapability = undefined
    try { await this.liveStreamCapability?.stop() } catch { /* best-effort */ }
    this.liveStreamCapability = undefined

    this.heartbeat?.stop()
    this.unregisterRelease?.()
    this.unregisterRelease = undefined
    this.unwatchLease?.()
    this.unwatchLease = undefined
    const driver = this.driver
    if (driver && this.remote !== undefined) {
      // An ended session has nothing to delete; a lost one gets only the release bound.
      if (this.disconnectKind === 'lost') {
        await withinBound(this.releaseRemote(driver), REMOTE_RELEASE_BOUND_MS)
      } else if (this.disconnectKind === undefined) {
        const boundMs = this.options.timing?.cleanupReleaseBoundMs ?? CLEANUP_RELEASE_BOUND_MS
        await withinBound(this.releaseRemote(driver), boundMs)
      }
    } else {
      try {
        if (driver) {
          await driver.deleteSession()
        }
      } catch {
        // session may already be closed
      }
    }
    await this.stopStartedAppium()
    // A leased device goes back to its plugin after its session is deleted.
    const releaseLease = this.releaseLease
    this.lease = undefined
    this.releaseLease = undefined
    this.link = undefined
    this.leaseEnded = undefined
    await releaseLease?.()
    this.driver = null
    this.heartbeat = undefined
    this.place = undefined
    this.remote = undefined
    this.lastRefs = {}
    this.config = null
    this.consoleLogs = []
    this.consoleDrainIndex = 0
    this.appPackage = null
    this.appPid = null
    this.appRegistry = null
    this.activeWebContext = null
    this.currentContext = null
  }

  // Starts the next attempt on a new app session, opened as setup opened the first and with the
  // config it kept, so `appState` again decides whether the app's data is cleared. The session is
  // deleted and a leased device goes back to its plugin before another is leased. It throws
  // nothing: a session that cannot be had answers a typed failure and leaves nothing open.
  async startFreshAttempt(hooks?: FreshAttemptHooks): Promise<FreshAttemptResult> {
    const config = this.config
    if (config === null) return appSessionUnavailable('The adapter was never set up.')
    const previous = this.remote
    const place = this.place
    if (this.lease !== undefined && hooks?.beforeSessionReplaced !== undefined) {
      const boundMs = this.options.timing?.cleanupReleaseBoundMs ?? CLEANUP_RELEASE_BOUND_MS
      await withinBound(Promise.resolve().then(() => hooks.beforeSessionReplaced?.()), boundMs)
    }
    await this.cleanup()
    try {
      await this.setup(config)
      return { ok: true, sessionReplaced: true }
    } catch (error) {
      const failed = this.freshAttemptFailed(error, previous, place)
      await this.cleanup()
      return failed
    }
  }

  private freshAttemptFailed(
    error: unknown,
    previous: RemoteDeviceConfig | undefined,
    place: RemotePlaceEvidence | undefined,
  ): FreshAttemptResult {
    const remotes = [this.remote, previous].filter((remote) => remote !== undefined)
    const scrub = (text: string) =>
      remotes.reduce((scrubbed, remote) => scrubDeviceEndpoint(scrubbed, remote), text)
    const remote =
      place?.place === 'remote'
        ? { name: place.name, protocol: place.protocol, origin: place.origin }
        : undefined
    if (error instanceof RemoteRefusalError) {
      const message = scrub(error.message)
      return {
        ok: false,
        outcome: { cause: 'remote-refused', message, ...(remote === undefined ? {} : { remote }) },
      }
    }
    const text = error instanceof Error ? error.message : String(error)
    return appSessionUnavailable(scrub(text), remote)
  }

  // Whether we've ever successfully observed via a web context.
  // Once true, we know a WebView/browser exists and should retry rather than
  // falling back to native (which returns an opaque WebView and can crash UiAutomator2).
  private hasSeenWebContext = false

  async observe(): Promise<ScreenState> {
    if (!this.driver) {
      throw new Error('AndroidPlatformAdapter not initialized — call setup() first')
    }
    this.refuseAfterDisconnect()
    try {
      return await this.holdingHeartbeat(() => this.observeScreen())
    } catch (error) {
      throw this.withoutEndpoint(error)
    }
  }

  private async observeScreen(): Promise<ScreenState> {
    if (!this.driver) {
      throw new Error('AndroidPlatformAdapter not initialized — call setup() first')
    }

    // Dynamically detect web contexts (handles browserName sessions, native browser
    // apps like Chrome opened via appPackage, and hybrid apps with WebViews).
    const webState = await this.tryObserveWeb()
    if (webState) {
      this.hasSeenWebContext = true
      return webState
    }

    // If we previously had web content, the page is likely transitioning (navigation,
    // new tab, etc.).  Wait for the web context to come back before giving up.
    if (this.hasSeenWebContext) {
      for (const delay of [2000, 3000]) {
        await this.driver.pause(delay)
        const retry = await this.tryObserveWeb()
        if (retry) return retry
      }
    }

    // No web context available — fall back to native XML observation.
    // Wrapped in try-catch because calling getPageSource() on Chrome's native
    // view hierarchy can crash UiAutomator2's instrumentation process.
    this.activeWebContext = null
    try {
      return await this.observeNative()
    } catch {
      this.lastRefs = {}
      // Schema-valid empty text-only state with the diagnostic tree; no elements, so no `refMap`.
      return {
        platform: 'android',
        tree: '(native observation unavailable — WebView content not accessible)',
        elements: [],
        refMap: {},
        timestamp: Date.now(),
        metadata: {
          captureMode: 'textOnly',
          coordSpace: 'viewport',
          viewportWidth: 0,
          viewportHeight: 0,
          scroll: { offsetX: 0, offsetY: 0, contentWidth: 0, contentHeight: 0 },
        },
      }
    }
  }

  async execute(action: ActionsFor<'android'>): Promise<ActionResult> {
    if (!this.driver) {
      throw new Error('AndroidPlatformAdapter not initialized — call setup() first')
    }
    const lost = this.disconnectSummary
    if (lost !== undefined) return { success: false, error: lost }
    const result = await this.holdingHeartbeat(() => this.executeOnDevice(action))
    if (this.remote === undefined || result.error === undefined) return result
    return { ...result, error: scrubDeviceEndpoint(result.error, this.remote) }
  }

  private async executeOnDevice(action: ActionsFor<'android'>): Promise<ActionResult> {
    try {
      // Ensure we're in the right context before acting
      if (this.activeWebContext) {
        await this.ensureContext(this.activeWebContext)
      }
      return await this.executeAction(action)
    } catch (err) {
      this.remoteCommandFailed(err)
      let screenshot: Buffer | undefined
      if (this.disconnectKind === undefined) {
        try {
          screenshot = await this.captureScreenshot()
        } catch {
          // ignore screenshot failure
        }
      }
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
        screenshot,
      }
    }
  }

  async screenshot(): Promise<Buffer | undefined> {
    this.refuseAfterDisconnect()
    try {
      return await this.holdingHeartbeat(() => this.screenshotScreen())
    } catch (error) {
      throw this.withoutEndpoint(error)
    }
  }

  private async screenshotScreen(): Promise<Buffer | undefined> {
    if (this.activeWebContext) {
      await this.ensureContext(this.activeWebContext)
    } else {
      try { await this.ensureContext('NATIVE_APP') } catch { /* best-effort */ }
    }
    const buf = await this.captureScreenshot()
    if (buf && this.driver) {
      // Screenshot and window dims can differ on WebView; coords stay viewport-space, logged here.
      try {
        const { getImageDimensions } = await import('@vostride/agent-qa-runner-local')
        const dims = await getImageDimensions(buf)
        const { width } = await this.driver.getWindowSize()
        if (dims && Math.abs(dims.width - width) > 1) {
          // eslint-disable-next-line no-console
          console.warn(`[android-adapter] screenshot width ${dims.width} != window width ${width} (coord-space divergence, handled by scaleFactor)`)
        }
      } catch { /* best-effort assertion */ }
    }
    return buf
  }

  // ---------------------------------------------------------------------------
  // Device log capture
  // ---------------------------------------------------------------------------

  async pollDeviceLogs(): Promise<void> {
    if (!this.captureConsole) return
    if (!this.driver || this.disconnectKind !== undefined) return
    const driver = this.driver
    try {
      const logs = await this.holdingHeartbeat(
        () => driver.getLogs('logcat') as Promise<{ message: string; timestamp?: number }[]>,
      )
      for (const entry of logs) {
        const parsed = parseLogcatLine(entry.message, entry.timestamp ?? Date.now(), this.appPid)
        if (!parsed) continue
        this.consoleLogs.push(parsed)
      }
      if (this.consoleLogs.length > 1000) {
        this.consoleLogs = this.consoleLogs.slice(-500)
      }
    } catch {
      // getLogs may fail in some Appium configurations
    }
  }

  drainConsoleLogs(level?: string): ConsoleLogEntry[] {
    const newLogs = this.consoleLogs.slice(this.consoleDrainIndex)
    this.consoleDrainIndex = this.consoleLogs.length
    if (!level) return newLogs
    return newLogs.filter(e => e.level === level)
  }

  // `takeScreenshot()` only: `screenshot()` switches the Appium context mid-step.
  get liveStream(): LiveStreamCapability {
    this.liveStreamCapability ??= createSnapshotLiveStream({
      capture: () => this.holdingHeartbeat(() => this.captureScreenshot()),
    })
    return this.liveStreamCapability
  }

  get recording(): RecordingCapability | undefined {
    const driver = this.driver
    const config = this.config?.recording
    if (!driver || !config) return undefined
    if (this.recordingCapability) return this.recordingCapability
    const hold = <T>(work: () => Promise<T>): Promise<T> => this.holdingHeartbeat(work)
    let running = false
    let busy = false
    let needsCleanup = false
    async function recover() {
      if (!needsCleanup) return
      await driver!.stopRecordingScreen()
      needsCleanup = false
    }
    this.recordingCapability = {
      async start() {
        if (busy || running) throw new Error('Recording already started')
        busy = true
        try {
          await recover()
          const videoSize = config.videoSize
            ? `${config.videoSize.width}x${config.videoSize.height}`
            : undefined
          needsCleanup = true
          try {
            await hold(() =>
              driver.startRecordingScreen({ videoSize, timeLimit: 1800, forceRestart: true }),
            )
          } catch (error) {
            try { await recover() } catch { /* Retry driver cleanup before reuse. */ }
            throw error
          }
          needsCleanup = false
          running = true
          return {}
        } finally { busy = false }
      },
      async stop() {
        if (busy) throw new Error('Recording operation already in progress')
        busy = true
        try {
          if (!running) { await recover(); return undefined }
          running = false
          let base64Video: string
          try {
            base64Video = await hold(() => driver.stopRecordingScreen())
          } catch (error) {
            needsCleanup = true
            try { await recover() } catch { /* Retry driver cleanup before reuse. */ }
            throw error
          }
          if (!base64Video) return undefined
          await mkdir(config.videoDir, { recursive: true })
          const stagingPath = join(config.videoDir, `${randomUUID()}.mp4`)
          try {
            await writeFile(stagingPath, Buffer.from(base64Video, 'base64'))
          } catch (error) {
            await rm(stagingPath, { force: true }).catch(() => undefined)
            throw error
          }
          return { stagingPath, contentType: 'video/mp4' }
        } finally { busy = false }
      },
    }
    return this.recordingCapability
  }

  // Where this test ran; undefined before setup and after cleanup.
  get placeEvidence(): RemotePlaceEvidence | undefined {
    const place = this.place
    if (place?.place !== 'remote') return place
    const plugin = this.lease?.plugin
    const failureKind = this.leaseEnded?.kind ?? this.disconnectKind
    return {
      ...place,
      ...(plugin !== undefined ? { plugin } : {}),
      ...(plugin !== undefined && this.link !== undefined ? { link: this.link } : {}),
      ...(this.heartbeat !== undefined ? { heartbeat: this.heartbeat.counts() } : {}),
      ...(failureKind !== undefined ? { failureKind } : {}),
    }
  }

  // The device a plugin leased for this test; undefined on a url remote, here, and after cleanup.
  get remoteLease(): RemoteLease | undefined {
    return this.lease
  }

  // The session's page at the plugin's vendor, from started or else the acquire's answer.
  get remoteLink(): string | undefined {
    return this.link
  }

  get isBrowserDisconnected(): boolean {
    return this.disconnectKind !== undefined
  }

  // The sentence a test whose remote session was lost or ended fails with.
  get disconnectSummary(): string | undefined {
    const remote = this.remote
    const kind = this.disconnectKind
    if (remote === undefined || kind === undefined) return undefined
    if (this.leaseEnded !== undefined) return this.leaseEnded.message
    return remoteDeviceLostSentence(kind, {
      remote,
      device: this.deviceName,
      ...(this.disconnectError !== undefined ? { error: this.disconnectError } : {}),
    })
  }

  private async openedRemote(
    driver: WebdriverIO.Browser,
    remote: RemoteDeviceConfig,
  ): Promise<void> {
    // Registered before any further request, so a signal releases a session that just opened;
    // a leased device goes back to its plugin after its session is deleted.
    const sessions = this.options.sessions
    const releaseLease = this.releaseLease
    if (sessions !== undefined) {
      this.unregisterRelease = sessions.register(() =>
        releaseLease === undefined
          ? this.releaseRemote(driver)
          : this.releaseRemote(driver).then(releaseLease, releaseLease),
      )
    }
    // The plugin host registers the lease's release too, so the lease itself waits for the delete
    // whichever path releases it first. An ended session has nothing to delete.
    this.lease?.beforeRelease(() =>
      this.disconnectKind === 'ended' ? Promise.resolve() : this.releaseRemote(driver),
    )
    driver.on('result', (event: { command?: string; result?: unknown }) => {
      if (this.driver !== driver) return
      if (event.command === 'deleteSession' || event.command === 'status') return
      const result = event.result
      if (typeof result === 'object' && result !== null && 'error' in result) {
        this.remoteCommandFailed((result as { error: unknown }).error)
      }
    })
    // A server's status describes the server, which may be a hub in front of the session's Appium,
    // so only a plugin's started answer names the session's version.
    const lease = this.lease
    let appiumVersion: string | undefined
    if (lease !== undefined) {
      this.watchLease(lease, driver)
      let started: { link?: string; appiumVersion?: string } = {}
      try {
        started = await lease.started(driver.sessionId ? { sessionId: driver.sessionId } : {})
      } catch {
        // A plugin's started is a courtesy; the session it leased is already open.
      }
      this.link = started.link ?? lease.link
      appiumVersion = started.appiumVersion
    }
    this.place = {
      place: 'remote',
      name: remote.name,
      protocol: 'appium',
      origin: remoteOriginText(remote.url),
      device: this.deviceName,
      ...(appiumVersion !== undefined ? { appiumVersion } : {}),
      ...(driver.sessionId ? { sessionId: driver.sessionId } : {}),
    }
    const intervalMs = this.options.timing?.heartbeatIntervalMs
    // Appium answers the timeouts from memory: it touches neither the device nor the app.
    this.heartbeat = createRemoteHeartbeat({
      ...(intervalMs !== undefined ? { intervalMs } : {}),
      beat: () => driver.getTimeouts(),
    })
  }

  // A plugin that stopped took its device with it, so the test ends as if the session was lost.
  private watchLease(lease: RemoteLease, driver: WebdriverIO.Browser): void {
    this.unwatchLease?.()
    this.unwatchLease = lease.onEnded((ended) => {
      if (this.driver !== driver || this.leaseEnded !== undefined) return
      this.leaseEnded = ended
      this.disconnectKind = 'lost'
      this.heartbeat?.stop()
    })
  }

  // Deletes the session once, whether a signal or cleanup asks first; the server keeps running.
  private releaseRemote(driver: WebdriverIO.Browser): Promise<void> {
    this.heartbeat?.stop()
    this.released ??= driver.deleteSession()
    return this.released
  }

  private remoteCommandFailed(error: unknown): void {
    if (this.remote === undefined || this.disconnectKind !== undefined) return
    const kind = classifyCommandFailure(error)
    if (kind === undefined) return
    this.disconnectKind = kind
    this.disconnectError = error
    this.heartbeat?.stop()
  }

  private refuseAfterDisconnect(): void {
    const lost = this.disconnectSummary
    if (lost !== undefined) throw new Error(lost)
  }

  // Every device operation holds the heartbeat off, so a beat never overlaps it.
  private async holdingHeartbeat<T>(work: () => Promise<T>): Promise<T> {
    const heartbeat = this.heartbeat
    if (heartbeat === undefined) return work()
    await heartbeat.enter()
    try {
      return await work()
    } finally {
      heartbeat.leave()
    }
  }

  // WebdriverIO's errors repeat the full request url, with its path and session id.
  private withoutEndpoint(error: unknown): unknown {
    const remote = this.remote
    if (remote === undefined) return error
    if (typeof error === 'string') return scrubDeviceEndpoint(error, remote)
    let current: unknown = error
    for (let depth = 0; current instanceof Error && depth < 8; depth += 1) {
      current.message = scrubDeviceEndpoint(current.message, remote)
      if (typeof current.stack === 'string') {
        current.stack = scrubDeviceEndpoint(current.stack, remote)
      }
      current = current.cause
    }
    return error
  }

  // ---------------------------------------------------------------------------
  // Observation
  // ---------------------------------------------------------------------------

  private async tryObserveWeb(): Promise<ScreenState | null> {
    const driver = this.driver!
    try {
      const contexts = await driver.getContexts() as string[]
      const explicitBrowserMode = this.config !== null && browserModeName(this.config) !== undefined
      const webCtx = contexts.find(c =>
        typeof c === 'string' && isTargetWebContext(c, this.appPackage, explicitBrowserMode)
      )
      if (!webCtx) return null

      await this.ensureContext(webCtx)

      // The in-page payload is attacker-shaped, so it is array-guarded and every field coerced.
      const raw = await driver.execute(WEB_OBSERVER_SCRIPT) as unknown
      if (!raw || typeof raw !== 'object') return null
      const payload = raw as Record<string, unknown>

      const rawNodes = payload.nodes
      if (!Array.isArray(rawNodes) || rawNodes.length === 0) return null

      const nodes: InterimNode[] = []
      for (const candidate of rawNodes) {
        const node = coerceWebInterimNode(candidate)
        if (node) nodes.push(node)
      }
      if (nodes.length === 0) return null

      const windowSize = await driver.getWindowSize()
      const viewport = coerceViewport(payload.viewport, { width: windowSize.width, height: windowSize.height })
      const scroll = coerceWebScroll(payload.scroll, viewport)
      const url = typeof payload.url === 'string' ? payload.url : undefined

      // Same builder pipeline as the native path — hybrid-app WebView runs share the one
      // schema type world. WebView contexts expose exact scroll (window/document reads).
      const { state, binding } = buildScreenState({
        platform: 'android',
        nodes,
        viewport,
        scroll,
        coordSpace: 'viewport',
        timestamp: Date.now(),
        ...(url !== undefined ? { url } : {}),
      })
      this.lastRefs = buildRefEntries(nodes, binding)
      this.activeWebContext = webCtx

      return state
    } catch {
      // Web observation failed — caller will fall back to native
      return null
    }
  }

  private async observeNative(): Promise<ScreenState> {
    const driver = this.driver!

    await this.ensureContext('NATIVE_APP')

    const [xml, viewport] = await Promise.all([
      driver.getPageSource(),
      driver.getWindowSize(),
    ])

    // The runner builder mints refs and the tree; `buildRefEntries` keeps execute-time lookup.
    const { nodes } = parseMobileSource(xml, 'android', viewport)
    const scroll = deriveMobileScroll(nodes, viewport)
    const { state, binding } = buildScreenState({
      platform: 'android',
      nodes,
      viewport,
      scroll,
      coordSpace: 'viewport',
      timestamp: Date.now(),
    })
    this.lastRefs = buildRefEntries(nodes, binding)

    return state
  }

  // ---------------------------------------------------------------------------
  // Context management
  // ---------------------------------------------------------------------------

  private async ensureContext(target: string): Promise<void> {
    if (this.currentContext === target) return
    try {
      await this.driver!.switchContext(target)
      this.currentContext = target
    } catch {
      // If switch fails, clear cache so next call retries
      this.currentContext = null
    }
  }

  // ---------------------------------------------------------------------------
  // Screenshots
  // ---------------------------------------------------------------------------

  private async captureScreenshot(): Promise<Buffer | undefined> {
    try {
      if (this.driver) {
        const base64 = await this.driver.takeScreenshot()
        const buf = Buffer.from(base64, 'base64')
        if (!this.activeWebContext) return buf
        // Flattened onto white in a WebView, so failure screenshots and previews are not black.
        try {
          const { flattenOntoWhite } = await import('@vostride/agent-qa-runner-local')
          return await flattenOntoWhite(buf)
        } catch {
          return buf
        }
      }
      return undefined
    } catch {
      return undefined
    }
  }

  /** Read the live text of a focused element handle; undefined when nothing is readable. */
  private async readElementText(el: { getText: () => Promise<string> }): Promise<string | undefined> {
    try {
      const value = await el.getText()
      return typeof value === 'string' ? value : undefined
    } catch {
      return undefined
    }
  }

  private async focusedMatches(xpath: string): Promise<boolean> {
    try {
      return await (await this.driver!.$(xpath)).isExisting()
    } catch {
      return false
    }
  }

  /** An empty field's getText() returns its hint, so a showing hint reads ''. */
  private async readFocusedValue(el: { getText: () => Promise<string> }): Promise<string | undefined> {
    if (await this.focusedMatches(FOCUSED_HINT_XPATH)) return ''
    return await this.readElementText(el)
  }

  // A secure-Appium refusal is recorded as unavailable and any other driver error as failed.
  private async runShell(
    verb: ShellActionMeta['verb'],
    args: { command: string; args: string[] },
  ): Promise<ActionResult> {
    try {
      await this.driver!.execute('mobile: shell', args)
      return { success: true }
    } catch (err) {
      if (isShellRefusal(err)) {
        const shellAction: ShellActionMeta = {
          verb,
          outcome: 'unavailable',
          reason: 'adb-shell-disabled',
        }
        return {
          success: false,
          error:
            `${verb} unavailable: Appium does not allow mobile: shell here (adb_shell is not `
            + 'enabled), so nothing was sent. Use pressBack, pressHome or keypress where they fit.',
          metadata: { shellAction },
        }
      }
      const detail = firstErrorLine(err)
      const shellAction: ShellActionMeta = { verb, outcome: 'failed', detail }
      return { success: false, error: `${verb} failed: ${detail}`, metadata: { shellAction } }
    }
  }

  /** The one submit mechanism on every Android path; pressed once, never retried. */
  private async pressEnter(): Promise<FillSubmitMeta> {
    try {
      await this.driver!.execute('mobile: pressKey', { keycode: ENTER_KEYCODE })
      return { sent: true, outcome: 'sent' }
    } catch (err) {
      return { sent: false, outcome: 'failed', detail: firstErrorLine(err) }
    }
  }

  // Line breaks into a single-line field are refused before typing.
  private refuseLineBreaks(action: { submit: boolean }, box: TextBox): ActionResult {
    const fillRefusal: FillRefusalMeta = {
      verb: 'fill',
      cause: 'single-line-field',
      evidence: 'text-has-line-breaks',
    }
    return {
      success: false,
      error:
        'fill: this field is single-line and the text has line breaks; nothing was typed. '
        + 'Send the text without line breaks, or use a multi-line field.',
      ...box,
      metadata: { fillRefusal, ...(action.submit ? { fillSubmit: { ...INPUT_FAILED } } : {}) },
    }
  }

  // Delivers once and reads back; an unverified result still presses Enter, a mismatch holds it.
  private async fillNativeCompound(
    el: FocusedField,
    action: { text: string; clearMode: 'replace' | 'append'; submit: boolean },
    box: TextBox,
  ): Promise<ActionResult> {
    const isAppend = action.clearMode === 'append'
    if (LINE_BREAK_RE.test(action.text) && await this.focusedMatches(FOCUSED_SINGLE_LINE_XPATH)) {
      return this.refuseLineBreaks(action, box)
    }
    const multiline = action.submit && await this.focusedMatches(FOCUSED_MULTILINE_XPATH)
    const secure = (await el.getAttribute('password').catch(() => null)) === 'true'
    const prior = isAppend ? await this.readFocusedValue(el) : ''

    try {
      if (isAppend) {
        await el.addValue(action.text)
      } else {
        await el.setValue(action.text)
      }
    } catch {
      return this.interruptedFill('native', secure, action, box)
    }

    const actual = prior === undefined ? undefined : await this.readFocusedValue(el)
    const verdict = compareFillReread({ expected: (prior ?? '') + action.text, actual, secure })
    return await this.settleFill(action, box, {
      path: 'native',
      verdict,
      multiline,
      enter: () => this.pressEnter(),
    })
  }

  /** The focused element handle, or undefined when UiAutomator2 reports none or the lookup fails. */
  private async focusedField(): Promise<FocusedField | undefined> {
    try {
      const el = await this.driver!.$(FOCUSED_XPATH)
      return (await el.isExisting()) ? el : undefined
    } catch {
      return undefined
    }
  }

  // `elsewhere` needs positive evidence: the read bounds of another observed field.
  private async focusIsElsewhere(
    handle: FocusedField,
    ref: string,
    bounds: { x: number; y: number; width: number; height: number },
  ): Promise<FocusVerdict> {
    let raw: string | null
    try {
      raw = await handle.getAttribute('bounds')
    } catch {
      return 'target'
    }
    const focused = parseBoundsAttr(raw)
    if (focused === undefined || rectWithin(focused, bounds)) return 'target'
    for (const [other, entry] of Object.entries(this.lastRefs)) {
      if (other === ref || !entry.bounds) continue
      const field = entry.editable === true || ANDROID_FILLABLE_ROLES.has(entry.role.toLowerCase())
      if (field && rectWithin(focused, entry.bounds)) return 'elsewhere'
    }
    return 'moved'
  }

  /** Ctrl+A then DEL as key input; clears only the view holding input focus. */
  private async clearByKeys(): Promise<void> {
    await this.driver!.execute('mobile: pressKey', CTRL_A)
    await this.driver!.execute('mobile: pressKey', { keycode: DEL_KEYCODE })
  }

  // Last resort when the tap left no handle; an append's prior is unknown, so at best unverified.
  private async fillKeyboardPath(
    action: { text: string; clearMode: 'replace' | 'append'; submit: boolean },
    box: TextBox,
    refData: MobileRefMap[string] | undefined,
  ): Promise<ActionResult> {
    const isAppend = action.clearMode === 'append'
    const kind = fieldKindOf(refData)
    if (kind === 'single-line' && LINE_BREAK_RE.test(action.text)) {
      return this.refuseLineBreaks(action, box)
    }
    try {
      if (!isAppend) await this.clearByKeys()
      await this.driver!.execute('mobile: type', { text: action.text })
    } catch {
      return this.interruptedFill('keyboard', false, action, box)
    }

    const handle = await this.focusedField()
    let secure = false
    let actual: string | undefined
    if (handle) {
      secure = await this.isSecure(handle)
      if (!isAppend) actual = await this.readFocusedValue(handle)
    }
    const verdict = compareFillReread({ expected: action.text, actual, secure })
    return await this.settleFill(action, box, {
      path: 'keyboard',
      verdict,
      multiline: kind === 'multi-line',
      enter: () => this.pressEnter(),
    })
  }

  // The caller has already checked that a focused handle is the referenced field.
  private async clearNativeOrKeyboard(
    box: TextBox,
    handle: FocusedField | undefined,
  ): Promise<ActionResult> {
    const path: InputPath = handle ? 'native' : 'keyboard'
    const before = handle ? await this.isSecure(handle) : false
    try {
      if (handle) await handle.clearValue()
      else await this.clearByKeys()
    } catch {
      return this.interruptedClear(path, before, box)
    }
    const readable = handle ?? (await this.focusedField())
    if (!readable) return this.settleClear(path, undefined, false, box)
    const secure = handle ? before : await this.isSecure(readable)
    return this.settleClear(path, await this.readFocusedValue(readable), secure, box)
  }

  private async isSecure(el: FocusedField): Promise<boolean> {
    return (await el.getAttribute('password').catch(() => null)) === 'true'
  }

  private settleClear(
    path: InputPath,
    actual: string | undefined,
    secure: boolean,
    box: TextBox,
  ): ActionResult {
    const verdict = compareFillReread({ expected: '', actual, secure, verb: 'clearText' })
    const fillVerdict: FillVerdictMeta = {
      verb: 'clearText',
      verdict: verdict.verdict,
      path,
      ...(verdict.secure ? { secure: true as const } : {}),
    }
    const metadata = { ...(verdict.meta ? { fillReread: verdict.meta } : {}), fillVerdict }
    return verdict.ok
      ? { success: true, ...box, metadata }
      : { success: false, error: verdict.selfCorrectingError, ...box, metadata }
  }

  /** A driver error while clearing ends the clear; it is never repeated. */
  private interruptedClear(path: InputPath, secure: boolean, box: TextBox): ActionResult {
    return {
      success: false,
      error:
        'clearText was interrupted by a driver error; the field may be partly cleared, and it '
        + 'was not cleared again. Re-observe the field before clearing it again.',
      ...box,
      metadata: {
        fillVerdict: {
          verb: 'clearText',
          verdict: 'unverified',
          path,
          ...(secure ? { secure: true as const } : {}),
        },
      },
    }
  }

  /** A driver error during delivery ends the fill: nothing is typed again and no Enter follows. */
  private interruptedFill(
    path: InputPath,
    secure: boolean,
    action: { submit: boolean },
    box: TextBox,
  ): ActionResult {
    const fillVerdict: FillVerdictMeta = {
      verb: 'fill',
      verdict: 'unverified',
      path,
      ...(secure ? { secure: true as const } : {}),
    }
    return {
      success: false,
      error:
        'fill: typing was interrupted by a driver error; the field may hold part of the text, '
        + 'and it was not typed again. Re-observe the field before filling it again.',
      ...box,
      metadata: { fillVerdict, ...(action.submit ? { fillSubmit: { ...INPUT_FAILED } } : {}) },
    }
  }

  // Holds Enter on a mismatch or a multi-line field; otherwise presses it once.
  private async settleFill(
    action: { submit: boolean },
    box: TextBox,
    settle: {
      path: InputPath
      verdict: ReturnType<typeof compareFillReread>
      multiline: boolean
      enter: () => Promise<FillSubmitMeta>
    },
  ): Promise<ActionResult> {
    const { path, verdict, multiline, enter } = settle
    const fillVerdict: FillVerdictMeta = {
      verb: 'fill',
      verdict: verdict.verdict,
      path,
      ...(verdict.secure ? { secure: true as const } : {}),
    }

    let fillSubmit: FillSubmitMeta | undefined
    if (action.submit) {
      if (verdict.verdict === 'mismatch') {
        fillSubmit = { sent: false, outcome: 'not-sent', reason: 'mismatch' }
      } else if (multiline) {
        fillSubmit = { sent: false, outcome: 'not-sent', reason: 'multi-line-field' }
      } else {
        fillSubmit = await enter()
      }
    }
    const notice = fillSubmit?.reason === 'multi-line-field' ? { data: MULTI_LINE_SUBMIT_NOTICE } : {}
    const metadata = {
      ...(verdict.meta ? { fillReread: verdict.meta } : {}),
      fillVerdict,
      ...(fillSubmit ? { fillSubmit } : {}),
    }
    if (!verdict.ok) return { success: false, error: verdict.selfCorrectingError, ...box, metadata }
    if (fillSubmit?.outcome === 'failed') {
      return {
        success: false,
        error:
          'fill typed the text, but Enter failed and was not sent again. Re-observe the screen; '
          + 'if the field still holds the text, submit it without typing it again.',
        ...box,
        metadata,
      }
    }
    return { success: true, ...box, ...notice, metadata }
  }

  /** A real W3C touch tap in the WebView context at the ref's CSS-pixel centre. */
  private async trustedWebTap(center: { x: number; y: number }): Promise<void> {
    await performTouch(this.driver!, this.driver!.action('pointer', { parameters: { pointerType: 'touch' } })
      .move({ x: Math.round(center.x), y: Math.round(center.y), origin: 'viewport' })
      .down({ button: 0 })
      .up({ button: 0 })
      )
  }

  /** Whether the tap left an editable field focused at the ref's point; read-only. */
  private async probeWebFocus(center: { x: number; y: number }): Promise<WebFocus> {
    const none: WebFocus = { editable: false, matches: false, multiline: false, secure: false }
    try {
      const raw = await this.driver!.execute(
        WEB_FOCUS_PROBE_SCRIPT, Math.round(center.x), Math.round(center.y),
      ) as unknown as Record<string, unknown> | null
      if (!raw || typeof raw !== 'object') return none
      return {
        editable: raw.editable === true,
        matches: raw.matches === true,
        multiline: raw.multiline === true,
        secure: raw.secure === true,
        ...(typeof raw.value === 'string' ? { value: raw.value } : {}),
      }
    } catch {
      return none
    }
  }

  /** Polls the read-only probe until the tap's field holds focus; returns the last answer. */
  private async awaitWebFocus(center: { x: number; y: number }): Promise<WebFocus> {
    let focus = await this.probeWebFocus(center)
    for (let poll = 1; poll < WEB_FOCUS_POLLS && !(focus.editable && focus.matches); poll++) {
      await this.driver!.pause(WEB_FOCUS_POLL_MS)
      focus = await this.probeWebFocus(center)
    }
    return focus
  }

  private async readWebFieldValue(): Promise<string | undefined> {
    try {
      const value = await this.driver!.execute(WEB_FIELD_VALUE_SCRIPT) as unknown
      return typeof value === 'string' ? value : undefined
    } catch {
      return undefined
    }
  }

  /** Runs a driver call from NATIVE_APP and always returns to the active WebView context. */
  private async withNativeContext<T>(fn: () => Promise<T>): Promise<T> {
    await this.ensureContext('NATIVE_APP')
    try {
      return await fn()
    } finally {
      if (this.activeWebContext) await this.ensureContext(this.activeWebContext)
    }
  }

  // A tap that leaves no editable field, or another field, focused writes nothing.
  private refuseFocus(
    verb: 'fill' | 'clearText',
    ref: string,
    focus: 'no-keyboard-focus' | 'focus-elsewhere' | Exclude<FocusVerdict, 'target'>,
    submit: boolean,
    box: TextBox,
  ): ActionResult {
    const nothing = verb === 'fill' ? 'nothing was typed' : 'nothing was cleared'
    let fillRefusal: FillRefusalMeta
    let error: string
    if (focus === 'moved') {
      fillRefusal = { verb, cause: 'target-not-found', evidence: 'stale-target' }
      error = `${verb}: after tapping ${ref}, the focused field is no longer where it was observed; `
        + `${nothing}. Re-observe and target the field where it is now.`
    } else if (focus === 'elsewhere') {
      fillRefusal = { verb, cause: 'not-editable', evidence: 'focus-elsewhere' }
      error = `${verb}: after tapping ${ref}, input focus is on another field; ${nothing}. `
        + 'Input is never sent to a field other than the target. Re-observe and target the field itself.'
    } else {
      fillRefusal = { verb, cause: 'not-editable', evidence: focus }
      error = `${verb}: the tap on ${ref} did not focus an editable field; ${nothing}. `
        + 'Target the input itself and try again.'
    }
    return {
      success: false,
      error,
      ...box,
      metadata: { fillRefusal, ...(submit ? { fillSubmit: { ...INPUT_FAILED } } : {}) },
    }
  }

  // Never success without the read-back judged against the empty string.
  private async clearWebViewField(
    ref: string,
    center: { x: number; y: number },
    box: TextBox,
  ): Promise<ActionResult> {
    const driver = this.driver!
    await this.trustedWebTap(center)
    const focus = await this.awaitWebFocus(center)
    if (!focus.editable || !focus.matches) {
      return this.refuseFocus('clearText', ref, webFocusEvidence(focus), false, box)
    }
    try {
      await driver.keys(['Control', 'a'])
      await driver.keys(['Backspace'])
    } catch {
      return this.interruptedClear('webview', focus.secure, box)
    }
    return this.settleClear('webview', await this.readWebFieldValue(), focus.secure, box)
  }

  // Trusted input only: no page script writes the field or fires an event.
  private async fillWebViewCompound(
    action: { ref: string; text: string; clearMode: 'replace' | 'append'; submit: boolean },
    box: TextBox,
    center: { x: number; y: number },
  ): Promise<ActionResult> {
    const driver = this.driver!
    const isAppend = action.clearMode === 'append'
    await this.trustedWebTap(center)
    const focus = await this.awaitWebFocus(center)
    if (!focus.editable || !focus.matches) {
      return this.refuseFocus('fill', action.ref, webFocusEvidence(focus), action.submit, box)
    }
    if (!focus.multiline && LINE_BREAK_RE.test(action.text)) {
      return this.refuseLineBreaks(action, box)
    }
    const prior = isAppend ? focus.value : ''
    try {
      if (isAppend) {
        await driver.keys(focus.multiline ? ['Control', 'End'] : ['End'])
      } else {
        await driver.keys(['Control', 'a'])
        await driver.keys(['Backspace'])
      }
      await this.withNativeContext(() => driver.execute('mobile: type', { text: action.text }))
    } catch {
      return this.interruptedFill('webview', focus.secure, action, box)
    }
    const actual = prior === undefined ? undefined : await this.readWebFieldValue()
    const verdict = compareFillReread({
      expected: (prior ?? '') + action.text,
      actual,
      secure: focus.secure,
    })
    return await this.settleFill(action, box, {
      path: 'webview',
      verdict,
      multiline: focus.multiline,
      enter: () => this.withNativeContext(() => this.pressEnter()),
    })
  }

  // Native swipes trust `scrollGesture`'s boolean; WebView swipes compare every scroller by id.
  private async buildAndroidScrollPrimitives(
    scrollDirection: Direction,
    maxSwipes: number,
    factor = 1,
  ): Promise<ScrollPrimitives> {
    const driver = this.driver!
    const viewport = await driver.getWindowSize()
    const axisLength = scrollDirection === 'left' || scrollDirection === 'right' ? viewport.width : viewport.height
    const distance = Math.max(1, Math.round(axisLength * 0.6 * factor))

    const webViewSwipe = async (direction: Direction, ref?: Ref): Promise<SwipeSignal> => {
      let sx = Math.round(viewport.width / 2)
      let sy = Math.round(viewport.height / 2)
      if (ref) {
        const { center } = new MobileElementResolver(this.lastRefs).resolve(ref)
        sx = Math.round(center.x)
        sy = Math.round(center.y)
      }
      const before = await this.readWebViewScrollers()
      const pts = computeSwipe(sx, sy, fingerDirectionFor(direction), distance)
      await performTouch(driver, driver.action('pointer', { parameters: { pointerType: 'touch' } })
        .move({ x: pts.startX, y: pts.startY })
        .down({ button: 0 })
        .move({ x: pts.endX, y: pts.endY, duration: 300 })
        .up({ button: 0 })
        )
      const after = await this.readWebViewScrollers()
      return webViewSwipeSignal(direction, before, after)
    }

    return {
      swipeOnce: async (direction: Direction, ref?: Ref): Promise<SwipeSignal> => {
        if (this.activeWebContext) return webViewSwipe(direction, ref)
        const area = gestureArea(
          ref
            ? new MobileElementResolver(this.lastRefs).resolve(ref).bounds
            : { x: 0, y: 0, width: viewport.width, height: viewport.height },
          direction,
          viewport,
        )
        // `scrollGesture` answers true when the list moved and more remains, false at its end.
        const canScrollMore = await driver.execute('mobile: scrollGesture', {
          left: Math.round(area.x),
          top: Math.round(area.y),
          width: Math.max(1, Math.round(area.width)),
          height: Math.max(1, Math.round(area.height)),
          direction,
          percent: 0.75 * factor,
        }) as unknown
        if (canScrollMore === true) return 'moved'
        if (canScrollMore === false) return 'at-boundary'
        return 'unknown'
      },
      nativeSearchScroll: async (target: string, ref?: Ref): Promise<boolean> => {
        // The search ignores the container, so an unknown ref must fail before it scrolls.
        if (ref) new MobileElementResolver(this.lastRefs).resolve(ref)
        // escapeUiSelectorText re-validates + escapes; a control char here throws and the loop
        // surfaces it (the case already rejected control chars up front, so this is escaping only).
        const escaped = escapeUiSelectorText(target)
        const selector =
          `new UiScrollable(new UiSelector().scrollable(true))`
          + `.scrollIntoView(new UiSelector().textContains("${escaped}"))`
        try {
          await driver.execute('mobile: scroll', { strategy: '-android uiautomator', selector, maxSwipes })
          return true
        } catch {
          return false
        }
      },
      readInterimTree: async (): Promise<InterimNode[]> => {
        const xml = await driver.getPageSource()
        const { nodes } = parseMobileSource(xml, 'android', viewport)
        return nodes
      },
    }
  }

  // The touch point cannot map into CSS coordinates, so the swipe is judged over every scroller.
  private async readWebViewScrollers(): Promise<IdentifiedScrollOffsets[] | undefined> {
    try {
      return parseWebViewScrollers(await this.driver!.execute(WEBVIEW_SCROLLERS_SCRIPT) as unknown)
    } catch {
      return undefined
    }
  }

  // On a resolution miss the registry is re-enumerated once before erroring; never a best guess.
  private async openApp(
    action: { appName: string } | { bundleId: string },
  ): Promise<ActionResult> {
    const driver = this.driver!
    let registry = await this.ensureAppRegistry()
    if (registry === null) {
      return {
        success: false,
        error:
          'openApp could not enumerate installed apps: "mobile: listApps" failed and the '
          + 'shell fallback is disabled. Retry with an explicit openApp {bundleId}, or set '
          + 'AGENT_QA_ANDROID_USE_MOBILE_SHELL=1 to allow the pm-list fallback.',
      }
    }

    if ('bundleId' in action) {
      // Explicit variant: skip matching, validate membership against the cached registry.
      if (!registry.some((entry) => entry.id === action.bundleId)) {
        return {
          success: false,
          error: `openApp: bundleId "${action.bundleId}" is not installed (not in the app registry). Verify the package id or use openApp {appName}.`,
        }
      }
      await driver.activateApp(action.bundleId)
      return { success: true, metadata: { openApp: { resolvedId: action.bundleId, matchKind: 'explicit' } } }
    }

    let resolution = resolveAppName(action.appName, registry)
    if (resolution.kind === 'unknown' || resolution.kind === 'ambiguous') {
      const fresh = await this.enumerateApps()
      if (fresh !== null) {
        this.appRegistry = fresh
        registry = fresh
        resolution = resolveAppName(action.appName, registry)
      }
    }

    switch (resolution.kind) {
      case 'exact':
      case 'fuzzy':
        await driver.activateApp(resolution.id)
        return { success: true, metadata: { openApp: { resolvedId: resolution.id, matchKind: resolution.kind } } }
      case 'ambiguous':
      case 'unknown': {
        const ids = resolution.candidates.map((c) => c.id).join(', ')
        const lead =
          resolution.kind === 'ambiguous' ? 'is ambiguous between installed apps' : 'did not match an installed app'
        return {
          success: false,
          error: `openApp: "${action.appName}" ${lead}. Closest candidates: ${ids || '(none)'}. Retry openApp {bundleId} with the exact package id.`,
        }
      }
    }
  }

  /** Return the cached registry, enumerating once on first use. Failed enumeration returns null (uncached). */
  private async ensureAppRegistry(): Promise<AppRegistryEntry[] | null> {
    if (this.appRegistry !== null) return this.appRegistry
    const enumerated = await this.enumerateApps()
    if (enumerated !== null) this.appRegistry = enumerated
    return enumerated
  }

  // Driver only, no adb; the `mobile: shell` fallback needs `AGENT_QA_ANDROID_USE_MOBILE_SHELL=1`.
  private async enumerateApps(): Promise<AppRegistryEntry[] | null> {
    const driver = this.driver!
    try {
      const raw = await driver.execute('mobile: listApps')
      return this.mapListApps(raw)
    } catch {
      if (process.env.AGENT_QA_ANDROID_USE_MOBILE_SHELL === '1') {
        try {
          const out = String(await driver.execute('mobile: shell', { command: 'pm', args: ['list', 'packages'] }))
          return this.parsePmListPackages(out)
        } catch {
          return null
        }
      }
      return null
    }
  }

  /** Coerce a `mobile: listApps` result (package-id-keyed map, or an array of entries) into the registry. */
  private mapListApps(raw: unknown): AppRegistryEntry[] {
    const labelOf = (value: unknown): string | undefined => {
      if (!value || typeof value !== 'object') return undefined
      const v = value as Record<string, unknown>
      for (const key of ['label', 'name', 'appName']) {
        const candidate = v[key]
        if (typeof candidate === 'string' && candidate.length > 0) return candidate
      }
      return undefined
    }
    const entries: AppRegistryEntry[] = []
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (!item || typeof item !== 'object') continue
        const v = item as Record<string, unknown>
        const id = v.packageName ?? v.bundleId ?? v.id
        if (typeof id !== 'string' || id.length === 0) continue
        const label = labelOf(item)
        entries.push(label !== undefined ? { id, label } : { id })
      }
    } else if (raw && typeof raw === 'object') {
      for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
        if (!id) continue
        const label = labelOf(value)
        entries.push(label !== undefined ? { id, label } : { id })
      }
    }
    return entries
  }

  /** Parse `pm list packages` output ("package:com.foo\n…") into id-only registry entries. */
  private parsePmListPackages(output: string): AppRegistryEntry[] {
    const entries: AppRegistryEntry[] = []
    for (const line of output.split('\n')) {
      const id = line.trim().replace(/^package:/, '')
      if (id) entries.push({ id })
    }
    return entries
  }

  // ---------------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------------

  private async executeAction(action: ActionsFor<'android'>): Promise<ActionResult> {
    const driver = this.driver!
    const resolver = new MobileElementResolver(this.lastRefs)
    const inWeb = !!this.activeWebContext

    switch (action.type) {
      case 'tap': {
        const { center, bounds } = resolver.resolve(action.ref)
        if (inWeb) {
          await driver.execute(
            'var el = document.elementFromPoint(arguments[0], arguments[1]); if (el) el.click();',
            center.x, center.y,
          )
        } else {
          await performTouch(driver, driver.action('pointer', { parameters: { pointerType: 'touch' } })
            .move({ x: Math.round(center.x), y: Math.round(center.y) })
            .down({ button: 0 })
            .up({ button: 0 })
            )
        }
        return { success: true, coordinates: center, boundingBox: bounds }
      }

      case 'fill': {
        // One `ActionResult` with re-read metadata; a mismatch fails once, with no internal retry.
        const { center, bounds } = resolver.resolve(action.ref)
        const refData = this.lastRefs[action.ref]
        const role = refData?.role?.toLowerCase()
        if (role && !ANDROID_FILLABLE_ROLES.has(role)) {
          return {
            success: false,
            error: `Element ${action.ref} is not fillable (role: ${role}). Use a textbox or input element instead.`,
          }
        }
        const box = { coordinates: center, boundingBox: bounds }
        if (inWeb) {
          return await this.fillWebViewCompound(action, box, center)
        }
        // Native fill — tap to focus, then run the compound from the focused-element handle.
        await performTouch(driver, driver.action('pointer', { parameters: { pointerType: 'touch' } })
          .move({ x: Math.round(center.x), y: Math.round(center.y) })
          .down({ button: 0 })
          .up({ button: 0 })
          )
        // The path is chosen here, before any text is delivered.
        const focusedEl = await this.focusedField()
        const verdict = focusedEl ? await this.focusIsElsewhere(focusedEl, action.ref, bounds) : 'target'
        if (verdict !== 'target') {
          return this.refuseFocus('fill', action.ref, verdict, action.submit, box)
        }
        if (focusedEl) return await this.fillNativeCompound(focusedEl, action, box)
        return await this.fillKeyboardPath(action, box, refData)
      }

      case 'nativeSelect': {
        const { center, bounds } = resolver.resolve(action.ref)
        const refData = this.lastRefs[action.ref]
        if (!isAndroidNativeSelectTarget(refData)) {
          return {
            success: false,
            error: 'nativeSelect only supports native Android picker/dropdown/list controls. Use tap, swipe, or tapCoordinate for custom controls.',
            coordinates: center,
            boundingBox: bounds,
          }
        }

        await performTouch(driver, driver.action('pointer', { parameters: { pointerType: 'touch' } })
          .move({ x: Math.round(center.x), y: Math.round(center.y) })
          .down({ button: 0 })
          .up({ button: 0 })
          )

        const option = await findAndroidNativeOption(driver, action.value)
        if (!option) {
          return {
            success: false,
            error: `Could not find native Android option "${action.value}". Open the control with tap, then use swipe/tap/tapCoordinate for custom controls.`,
            coordinates: center,
            boundingBox: bounds,
          }
        }

        if (typeof option.element.click === 'function') {
          await option.element.click()
        } else {
          return {
            success: false,
            error: `Could not click native Android option "${action.value}". Use tap, swipe, or tapCoordinate for custom controls.`,
            coordinates: center,
            boundingBox: bounds,
          }
        }

        return {
          success: true,
          coordinates: center,
          boundingBox: bounds,
          data: {
            requestedValue: action.value,
            matchedValue: option.matchedValue,
            matchStrategy: option.matchStrategy,
          },
        }
      }

      case 'scroll': {
        // Movement and boundaries come from `scrollGesture` or WebView offsets, never tree diffs.
        if (action.mode === 'untilVisible') {
          // Reject a hostile or control-char target up front, never interpolating it.
          try {
            escapeUiSelectorText(action.text)
          } catch (err) {
            return { success: false, error: err instanceof Error ? err.message : String(err) }
          }
          const primitives = await this.buildAndroidScrollPrimitives(action.direction, action.maxSwipes)
          const { meta } = await runUntilVisibleLoop(primitives, {
            target: action.text,
            direction: action.direction,
            maxSwipes: action.maxSwipes,
            retryOpposite: action.retryOpposite,
            ...(action.ref ? { ref: action.ref } : {}),
          })
          return { success: true, metadata: { scrollUntilVisible: meta } }
        }

        // direction mode: page / halfPage / toEnd.
        const factor = action.amount === 'halfPage' ? 0.5 : 1
        const primitives = await this.buildAndroidScrollPrimitives(action.direction, 0, factor)
        if (action.amount === 'toEnd') {
          const { meta } = await runToEndScroll(primitives, action.direction, action.ref)
          return { success: true, metadata: { scrollUntilVisible: meta } }
        }
        const { meta } = await runDirectionScroll(primitives, {
          direction: action.direction,
          ...(action.ref ? { ref: action.ref } : {}),
        })
        return { success: true, metadata: { scrollUntilVisible: meta } }
      }

      case 'swipe': {
        if (inWeb) {
          await this.ensureContext('NATIVE_APP')
        }
        const { width, height } = await driver.getWindowSize()

        // `path` drives explicit points; a direction swipes a page from the ref or screen center.
        let pts: { startX: number; startY: number; endX: number; endY: number }
        if (action.mode === 'path') {
          pts = {
            startX: Math.round(action.from.x),
            startY: Math.round(action.from.y),
            endX: Math.round(action.to.x),
            endY: Math.round(action.to.y),
          }
        } else {
          let sx = Math.round(width / 2)
          let sy = Math.round(height / 2)
          if (action.ref) {
            const { center } = resolver.resolve(action.ref)
            sx = Math.round(center.x)
            sy = Math.round(center.y)
          }
          const distance = Math.round(height * 0.6)
          pts = computeSwipe(sx, sy, action.direction, distance)
        }
        warnIfOutOfBounds({ x: pts.startX, y: pts.startY }, { width, height }, 'swipe')
        warnIfOutOfBounds({ x: pts.endX, y: pts.endY }, { width, height }, 'swipe')
        const swipeDuration = action.durationMs

        await performTouch(driver, driver.action('pointer', { parameters: { pointerType: 'touch' } })
          .move({ x: pts.startX, y: pts.startY })
          .down({ button: 0 })
          .move({ x: pts.endX, y: pts.endY, duration: swipeDuration })
          .up({ button: 0 })
          )
        if (inWeb) {
          await this.ensureContext(this.activeWebContext!)
        }
        return {
          success: true,
          startCoordinates: { x: pts.startX, y: pts.startY },
          endCoordinates: { x: pts.endX, y: pts.endY },
        }
      }

      case 'pinch': {
        const { width: pinchW, height: pinchH } = await driver.getWindowSize()
        let pcx = Math.round(pinchW / 2)
        let pcy = Math.round(pinchH / 2)

        if ('ref' in action) {
          const { center } = resolver.resolve(action.ref)
          pcx = Math.round(center.x)
          pcy = Math.round(center.y)
        } else {
          pcx = action.x
          pcy = action.y
        }
        warnIfOutOfBounds({ x: pcx, y: pcy }, { width: pinchW, height: pinchH }, 'pinch')

        const { finger1Start, finger1End, finger2Start, finger2End } = computePinch(pcx, pcy, action.scale)
        const pinchDuration = 500

        await performTouches(driver, [
          driver.action('pointer', { parameters: { pointerType: 'touch' } })
            .move({ x: Math.round(finger1Start.x), y: Math.round(finger1Start.y) })
            .down({ button: 0 })
            .move({ x: Math.round(finger1End.x), y: Math.round(finger1End.y), duration: pinchDuration })
            .up({ button: 0 }),
          driver.action('pointer', { parameters: { pointerType: 'touch' } })
            .move({ x: Math.round(finger2Start.x), y: Math.round(finger2Start.y) })
            .down({ button: 0 })
            .move({ x: Math.round(finger2End.x), y: Math.round(finger2End.y), duration: pinchDuration })
            .up({ button: 0 }),
        ])
        return { success: true, coordinates: { x: pcx, y: pcy } }
      }

      case 'multiTap': {
        const { width: mtW, height: mtH } = await driver.getWindowSize()
        let mtcx = Math.round(mtW / 2)
        let mtcy = Math.round(mtH / 2)

        if ('ref' in action) {
          const { center } = resolver.resolve(action.ref)
          mtcx = Math.round(center.x)
          mtcy = Math.round(center.y)
        } else {
          mtcx = action.x
          mtcy = action.y
        }
        warnIfOutOfBounds({ x: mtcx, y: mtcy }, { width: mtW, height: mtH }, 'multiTap')

        const positions = computeFingerPositions(mtcx, mtcy, action.fingers)
        await performTouches(
          driver,
          positions.map(pos =>
            driver.action('pointer', { parameters: { pointerType: 'touch' } })
              .move({ x: Math.round(pos.x), y: Math.round(pos.y) })
              .down({ button: 0 })
              .pause(100)
              .up({ button: 0 })
          )
        )
        return { success: true }
      }

      case 'longpress': {
        const { center } = resolver.resolve(action.ref)
        await performTouch(driver, driver.action('pointer', { parameters: { pointerType: 'touch' } })
          .move({ x: Math.round(center.x), y: Math.round(center.y) })
          .down({ button: 0 })
          .pause(action.duration ?? 1000)
          .up({ button: 0 })
          )
        return { success: true }
      }

      case 'waitFor': {
        // `text` and `gone` poll the native accessibility tree; `selector` is a web-only mode.
        if (action.on === 'selector') {
          return {
            success: false,
            error: 'waitFor {on:"selector"} (CSS/XPath) is a web-only mode. On native Android, wait on visible text with waitFor {on:"text"} or {on:"gone"}.',
          }
        }
        const wantPresent = action.on === 'text'
        const needle = action.text
        const deadline = Date.now() + action.timeoutMs
        for (;;) {
          let source = ''
          try {
            source = await driver.getPageSource()
          } catch {
            source = ''
          }
          if (source.includes(needle) === wantPresent) return { success: true }
          if (Date.now() >= deadline) break
          await driver.pause(Math.min(250, Math.max(1, deadline - Date.now())))
        }
        return {
          success: false,
          error: wantPresent
            ? `waitFor: text "${needle}" did not appear within ${action.timeoutMs}ms.`
            : `waitFor: text "${needle}" was still present after ${action.timeoutMs}ms.`,
        }
      }

      case 'delay': {
        await driver.pause(action.ms)
        return { success: true }
      }

      case 'keypress': {
        // Only `press` is meaningful on mobile; key hold and release are web-only.
        if (action.mode !== 'press') {
          return {
            success: false,
            error: `keypress {mode:"${action.mode}"} (key hold/release) is web-only. On mobile, emit keypress {mode:"press"} to send the key.`,
          }
        }
        for (const rawKey of action.keys) {
          const mapped = KEY_MAP[rawKey] ?? rawKey
          await driver.keys([mapped])
        }
        return { success: true }
      }

      // --- New actions ---

      case 'hideKeyboard': {
        try {
          await driver.hideKeyboard()
        } catch {
          try { await driver.execute('mobile: pressKey', { keycode: 4 }) } catch { /* best-effort */ }
        }
        return { success: true }
      }

      case 'clearText': {
        const { center, bounds } = resolver.resolve(action.ref)
        const clearRefData = this.lastRefs[action.ref]
        const clearRole = clearRefData?.role?.toLowerCase()
        if (clearRole && !ANDROID_FILLABLE_ROLES.has(clearRole)) {
          return {
            success: false,
            error: `Element ${action.ref} is not fillable (role: ${clearRole}). clearText only works on text inputs. Use a textbox or input element instead.`,
          }
        }
        if (inWeb) {
          return await this.clearWebViewField(action.ref, center, {
            coordinates: center,
            boundingBox: bounds,
          })
        }
        await performTouch(driver, driver.action('pointer', { parameters: { pointerType: 'touch' } })
          .move({ x: Math.round(center.x), y: Math.round(center.y) })
          .down({ button: 0 })
          .up({ button: 0 })
          )
        const clearBox = { coordinates: center, boundingBox: bounds }
        const clearHandle = await this.focusedField()
        const clearVerdict = clearHandle
          ? await this.focusIsElsewhere(clearHandle, action.ref, bounds)
          : 'target'
        if (clearVerdict !== 'target') {
          return this.refuseFocus('clearText', action.ref, clearVerdict, false, clearBox)
        }
        return await this.clearNativeOrKeyboard(clearBox, clearHandle)
      }

      // --- Android hardware / system verbs (numeric keycodes / typed driver args only) ---

      case 'pressBack':
        await driver.execute('mobile: pressKey', { keycode: 4 })
        return { success: true }

      case 'pressHome':
        await driver.execute('mobile: pressKey', { keycode: 3 })
        return { success: true }

      case 'pressRecent':
        await driver.execute('mobile: pressKey', { keycode: 187 })
        return { success: true }

      case 'openNotifications':
        await driver.execute('mobile: openNotifications')
        return { success: true }

      case 'openQuickSettings':
        // An args-array shell, never a concatenated command string.
        return await this.runShell('openQuickSettings', {
          command: 'cmd',
          args: ['statusbar', 'expand-settings'],
        })

      case 'intent': {
        // Extras pass as typed `startActivity` args, never interpolated into a shell string.
        const TYPE_TAG: Record<'string' | 'int' | 'long' | 'float' | 'bool', string> = {
          string: 's', int: 'i', long: 'l', float: 'f', bool: 'z',
        }
        const intentArgs: Record<string, unknown> = { action: action.action }
        if (action.data !== undefined) intentArgs.uri = action.data
        if (action.packageName !== undefined) intentArgs.package = action.packageName
        if (action.extras && action.extras.length > 0) {
          intentArgs.extras = action.extras.map(
            (e): [string, string, string] => [TYPE_TAG[e.type], e.key, e.value],
          )
        }
        await driver.execute('mobile: startActivity', intentArgs)
        return { success: true }
      }

      case 'keyevent': {
        // The keycode is allow-listed before any driver call, so a hostile string never reaches it.
        if (!/^KEYCODE_[A-Z0-9_]+$/.test(action.keycode)) {
          return {
            success: false,
            error: `keyevent: "${action.keycode}" is not a valid Android key code. Provide a symbolic code matching ^KEYCODE_[A-Z0-9_]+$ (e.g. KEYCODE_ENTER, KEYCODE_TAB).`,
          }
        }
        return await this.runShell('keyevent', {
          command: 'input',
          args: ['keyevent', action.keycode],
        })
      }

      case 'assertValue': {
        // The adapter resolves the source to a raw value; the runner-side comparator judges.
        if ('expr' in action) {
          if (!inWeb) {
            return {
              success: false,
              error: 'assertValue {expr} evaluates JavaScript and is only available in an Android WebView/browser context. Assert on a native signal, or run against a web target.',
            }
          }
          const value = await driver.execute(`return (${action.expr});`)
          return { success: true, data: value }
        }
        switch (action.source) {
          case 'url': {
            if (!inWeb) {
              return {
                success: false,
                error: 'assertValue {source:"url"} reads the browser URL and is only available in an Android WebView/browser context; native screens have no URL.',
              }
            }
            const value = await driver.execute('return window.location.href;')
            return { success: true, data: value }
          }
          case 'storage': {
            if (!inWeb) {
              return {
                success: false,
                error: 'assertValue {source:"storage"} reads Web Storage and is only available in an Android WebView/browser context.',
              }
            }
            const value = await driver.execute(
              'return Object.fromEntries(Object.keys(localStorage).map(function(k){return [k, localStorage.getItem(k)];}));',
            )
            return { success: true, data: value }
          }
          case 'network':
            return {
              success: false,
              error: 'assertValue {source:"network"} (HTTP log inspection) is not available on the Android adapter. Use a web target for network assertions, or assert on visible UI text.',
            }
        }
      }

      case 'drag': {
        const from = resolver.resolve(action.fromRef)
        const to = resolver.resolve(action.toRef)
        if (inWeb) await this.ensureContext('NATIVE_APP')
        await performTouch(driver, driver.action('pointer', { parameters: { pointerType: 'touch' } })
          .move({ x: Math.round(from.center.x), y: Math.round(from.center.y) })
          .down({ button: 0 })
          .pause(300)
          .move({ x: Math.round(to.center.x), y: Math.round(to.center.y), duration: 500 })
          .up({ button: 0 })
          )
        if (inWeb) await this.ensureContext(this.activeWebContext!)
        return { success: true }
      }

      case 'doubleTap': {
        const { center, bounds } = resolver.resolve(action.ref)
        const x = Math.round(center.x)
        const y = Math.round(center.y)
        await performTouch(driver, driver.action('pointer', { parameters: { pointerType: 'touch' } })
          .move({ x, y })
          .down({ button: 0 })
          .up({ button: 0 })
          .pause(50)
          .down({ button: 0 })
          .up({ button: 0 })
          )
        return { success: true, coordinates: center, boundingBox: bounds }
      }

      case 'openApp':
        return await this.openApp(action)

      case 'stopApp': {
        await driver.terminateApp(action.bundleId)
        return { success: true }
      }

      case 'setOrientation': {
        await driver.setOrientation(action.orientation === 'landscape' ? 'LANDSCAPE' : 'PORTRAIT')
        return { success: true }
      }

      case 'executeScript': {
        const result = await driver.execute(action.command, action.args ?? {})
        return { success: true, data: result }
      }

      case 'tapCoordinate': {
        const x = action.x
        const y = action.y
        const tcVp = await driver.getWindowSize()
        warnIfOutOfBounds({ x, y }, { width: tcVp.width, height: tcVp.height }, 'tapCoordinate')
        if (inWeb) {
          await driver.execute(
            'var el = document.elementFromPoint(arguments[0], arguments[1]); if (el) el.click();',
            x, y,
          )
        } else {
          await performTouch(driver, driver.action('pointer', { parameters: { pointerType: 'touch' } })
            .move({ x, y })
            .down({ button: 0 })
            .up({ button: 0 })
            )
        }
        return { success: true, coordinates: { x, y } }
      }

      // Runner-channel verbs never reach the adapter; one arriving here is a routing error.
      case 'reportValue':
      case 'assertAI':
      case 'extractAI':
      case 'setVariable':
        return {
          success: false,
          error: `Action "${action.type}" is handled by the runner dispatch seam and must not reach the Android adapter (runner-minted/author-channel verb). This indicates a dispatch routing error.`,
        }

      default:
        return assertNever(action)
    }
  }
}
