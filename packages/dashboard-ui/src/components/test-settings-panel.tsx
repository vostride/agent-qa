import {
  DEFAULT_PLANNER_LIMITS,
  DEFAULT_VIDEO_MODE,
  VIDEO_MODES,
  type VideoMode,
} from '@vostride/agent-qa-schema'
import { useYamlDocument } from '@/hooks/use-yaml-document'
import { useTargetDetails } from '@/hooks/use-target-details'
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import type { TFunction } from 'i18next'
import { useTranslation } from '@/i18n'
import { parseConfigNumberInput } from '@/components/config-manager/numeric-input'
import { Label } from '@/components/ui/label'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Separator } from '@/components/ui/separator'
import { RemoteChoice, RemoteName, RemoteUnlistedChoice } from '@/components/config-manager/remotes-section'
import { REMOTES_COPY, remotePickNotListedParts } from '@/lib/config-copy'
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from '@/components/ui/select'

interface TestSettingsPanelProps {
  content: string
  onChange: (yaml: string) => void
  selectedTarget?: string
  isTest?: boolean
}

// No remote name and no video value has parentheses, so this option can only mean "inherit".
const INHERIT_ENTRY = '(inherited)'

const BROWSERS = [
  { value: 'chromium', label: 'Chromium' },
  { value: 'firefox', label: 'Firefox' },
  { value: 'webkit', label: 'WebKit' },
]

function ih(t: TFunction, value: unknown): string {
  if (value === undefined || value === null) return ''
  return t('editor.settings.inherited', { value: String(value) })
}

// The remote's name is an element, so the sentence is split at its slot and the name put between.
function inheritedParts(t: TFunction, value: ReactNode): ReactNode[] {
  const sentence = String(t('editor.settings.inherited', { skipInterpolation: true } as never))
  return sentence.split(/\{\{\s*value\s*\}\}/).flatMap((piece, index) => {
    const before = index > 0 ? [value] : []
    return piece ? [...before, piece] : before
  })
}

function ihBool(t: TFunction, value: unknown): string {
  if (value === true) return t('editor.settings.inheritedOn')
  if (value === false) return t('editor.settings.inheritedOff')
  return t('editor.settings.inheritedUnset')
}

type MobileAppState = 'preserve' | 'reset'

const AUTH_STATE_NAME_PATTERN = /^[a-z][a-z0-9-]*[a-z0-9]$/
const AUTH_STATE_KEYS = new Set(['name', 'load', 'capture'])

interface ParsedAuthStateUse {
  present: boolean
  valid: boolean
  name: string
  load: boolean
  capture: boolean
}

function inheritedAppStateLabel(t: TFunction, value: MobileAppState | undefined): string {
  if (value === 'preserve') return ih(t, t('editor.settings.mobile.preserve'))
  if (value === 'reset') return ih(t, t('editor.settings.mobile.reset'))
  return t('editor.settings.mobile.selectAppState')
}

function videoLabel(t: TFunction, mode: VideoMode): string {
  const labels = {
    always: t('editor.settings.video.always'),
    'on-failure': t('editor.settings.video.onFailure'),
    never: t('editor.settings.video.never'),
  } satisfies Record<VideoMode, string>
  return labels[mode]
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValidAuthStateName(value: string): boolean {
  return AUTH_STATE_NAME_PATTERN.test(value)
}

function parseAuthStateUse(value: unknown): ParsedAuthStateUse {
  if (value === undefined) {
    return { present: false, valid: false, name: '', load: true, capture: false }
  }

  if (typeof value === 'string') {
    const name = value.trim()
    return isValidAuthStateName(name)
      ? { present: true, valid: true, name, load: true, capture: false }
      : { present: true, valid: false, name: '', load: true, capture: false }
  }

  if (isPlainRecord(value)) {
    const keysAreKnown = Object.keys(value).every((key) => AUTH_STATE_KEYS.has(key))
    const name = typeof value.name === 'string' ? value.name.trim() : ''
    const loadValid = value.load === undefined || typeof value.load === 'boolean'
    const captureValid = value.capture === undefined || typeof value.capture === 'boolean'
    if (keysAreKnown && isValidAuthStateName(name) && loadValid && captureValid) {
      return {
        present: true,
        valid: true,
        name,
        load: value.load !== false,
        capture: value.capture === true,
      }
    }
  }

  return { present: true, valid: false, name: '', load: true, capture: false }
}

function serializeAuthStateUse(name: string, load: boolean, capture: boolean): string | { name: string; load?: boolean; capture?: boolean } {
  if (load && !capture) return name
  return {
    name,
    ...(!load ? { load: false } : {}),
    ...(capture ? { capture: true } : {}),
  }
}

interface WholeNumberInputProps {
  label: string
  value: number | undefined
  placeholder: string
  onCommit: (value: number | undefined) => void
  min?: number
}

// A count reaches the YAML only as a whole number of min or more; else it stays with an inline error.
function WholeNumberInput({ label, value, placeholder, onCommit, min = 1 }: WholeNumberInputProps) {
  const inputId = useId()
  const errorId = useId()
  const [text, setText] = useState(value === undefined ? '' : String(value))
  const [error, setError] = useState<string | null>(null)
  const [syncedValue, setSyncedValue] = useState(value)

  const parse = (raw: string) => parseConfigNumberInput(raw, { label, min, integer: true, allowEmpty: true })

  // The YAML changed from outside (not by this box's own commit): show the new value.
  if (syncedValue !== value) {
    setSyncedValue(value)
    const current = parse(text)
    if (current.error !== null || current.value !== value) {
      setText(value === undefined ? '' : String(value))
      setError(null)
    }
  }

  function edit(raw: string) {
    setText(raw)
    const parsed = parse(raw)
    setError(parsed.error)
    if (parsed.error === null) onCommit(parsed.value)
  }

  return (
    <div className="space-y-0.5">
      <Label htmlFor={inputId} className="text-[11px] text-muted-foreground">{label}</Label>
      <Input
        id={inputId}
        type="text"
        inputMode="numeric"
        value={text}
        onChange={(e) => edit(e.target.value)}
        placeholder={placeholder}
        aria-invalid={error === null ? undefined : true}
        aria-describedby={error === null ? undefined : errorId}
        className="h-7 text-xs"
      />
      {error !== null && (
        <p id={errorId} className="text-[11px] text-destructive break-words">{error}</p>
      )}
    </div>
  )
}

export function TestSettingsPanel({ content, onChange, selectedTarget, isTest = true }: TestSettingsPanelProps) {
  const { t } = useTranslation()
  const { doc, getIn, setIn, deleteIn } = useYamlDocument(content)
  const videoId = useId()

  function handleSet(path: string[], value: unknown) {
    if (value === '' || value === undefined || value === null) {
      onChange(deleteIn(path))
    } else {
      onChange(setIn(path, value))
    }
  }

  function handleBoolSet(path: string[], checked: boolean, globalDefault: boolean | undefined) {
    if (checked === (globalDefault ?? false)) {
      onChange(deleteIn(path))
    } else {
      onChange(setIn(path, checked))
    }
  }

  const { targets: targetDetails, globalUse: g, remotes, isLoading: detailsLoading } = useTargetDetails()
  const targetPlatform = selectedTarget ? targetDetails[selectedTarget]?.platform : undefined
  const isMobile = targetPlatform === 'android' || targetPlatform === 'ios'

  const browser = getIn(['use', 'browser', 'name']) as string | undefined
  const rawRemote = getIn(['use', 'browser', 'remote'])
  const remote = rawRemote === undefined || rawRemote === null ? undefined : String(rawRemote)
  const headless = getIn(['use', 'browser', 'headless']) as boolean | undefined
  const viewportWidth = getIn(['use', 'browser', 'viewport', 'width']) as number | undefined
  const viewportHeight = getIn(['use', 'browser', 'viewport', 'height']) as number | undefined
  const stepTimeout = getIn(['use', 'timeout', 'step']) as string | undefined
  const testTimeout = getIn(['use', 'timeout', 'test']) as string | undefined
  const navTimeout = getIn(['use', 'timeout', 'navigation']) as string | undefined
  const plannerMaxActions = getIn(['use', 'planner', 'maxActions']) as number | undefined
  const plannerMaxPlanningTurns = getIn(['use', 'planner', 'maxPlanningTurns']) as number | undefined
  const plannerPrevStepCount = getIn(['use', 'planner', 'previousStepCount']) as number | undefined
  const logConsole = getIn(['use', 'logCapture', 'console']) as boolean | undefined
  const logNetwork = getIn(['use', 'logCapture', 'network']) as boolean | undefined
  const llm = getIn(['use', 'llm']) as string | undefined
  const parallel = getIn(['use', 'parallel']) as boolean | undefined
  const device = getIn(['use', 'device']) as string | undefined
  const appState = getIn(['use', 'mobile', 'appState']) as MobileAppState | undefined
  const rawAuthState = useMemo(() => {
    try {
      return (doc?.toJSON() as { use?: { authState?: unknown } } | null)?.use?.authState
    } catch {
      return undefined
    }
  }, [doc])
  const parsedAuthState = useMemo(() => parseAuthStateUse(rawAuthState), [rawAuthState])
  const [draftAuthStateName, setDraftAuthStateName] = useState(parsedAuthState.valid ? parsedAuthState.name : '')
  const retries = getIn(['use', 'retries']) as number | undefined
  const rawVideo = getIn(['use', 'video'])
  const video = rawVideo === undefined || rawVideo === null ? undefined : String(rawVideo)
  const unlistedVideo =
    video !== undefined && video !== '' && !VIDEO_MODES.some((mode) => mode === video) ? video : undefined

  const gHeadless = g?.browser?.headless
  const gRemote = g?.browser?.remote
  const inheritedPlace =
    gRemote === undefined || gRemote === 'local' ? (
      ih(t, REMOTES_COPY.thisMachine)
    ) : (
      <>{inheritedParts(t, <RemoteName key="name" name={gRemote} />)}</>
    )
  const unlistedRemote =
    remote !== undefined && remote !== '' && remote !== 'local' && !remotes.some(({ name }) => name === remote)
      ? remote
      : undefined
  const gLogConsole = g?.logCapture?.console
  const gLogNetwork = g?.logCapture?.network
  const gParallel = g?.parallel
  const gAppState = g?.mobile?.appState
  const inheritedVideo = ih(t, videoLabel(t, g?.video ?? DEFAULT_VIDEO_MODE))
  const mobileDevicePlaceholder = isTest
    ? t('editor.settings.mobile.devicePlaceholderTest')
    : t('editor.settings.mobile.devicePlaceholderSuite')
  const authStateName = draftAuthStateName.trim()
  const authStateNameInvalid = authStateName.length > 0 && !isValidAuthStateName(authStateName)
  const authStateControlsEnabled = authStateName.length > 0 && !authStateNameInvalid
  const authStateLoad = parsedAuthState.valid ? parsedAuthState.load : true
  const authStateCapture = parsedAuthState.valid ? parsedAuthState.capture : false

  useEffect(() => {
    setDraftAuthStateName(parsedAuthState.valid ? parsedAuthState.name : '')
  }, [parsedAuthState.valid, parsedAuthState.name])

  function handleAppStateSet(value: MobileAppState) {
    if (value === gAppState) {
      onChange(deleteIn(['use', 'mobile', 'appState']))
    } else {
      onChange(setIn(['use', 'mobile', 'appState'], value))
    }
  }

  function writeAuthStateUse(name: string, load: boolean, capture: boolean) {
    onChange(setIn(['use', 'authState'], serializeAuthStateUse(name, load, capture)))
  }

  function handleAuthStateNameChange(value: string) {
    setDraftAuthStateName(value)
    const nextName = value.trim()
    if (nextName.length === 0) {
      onChange(deleteIn(['use', 'authState']))
      return
    }
    if (!isValidAuthStateName(nextName)) return
    writeAuthStateUse(nextName, authStateLoad, authStateCapture)
  }

  function handleAuthStateLoadChange(checked: boolean) {
    if (!authStateControlsEnabled) return
    writeAuthStateUse(authStateName, checked, authStateCapture)
  }

  function handleAuthStateCaptureChange(checked: boolean) {
    if (!authStateControlsEnabled) return
    writeAuthStateUse(authStateName, authStateLoad, checked)
  }

  return (
    <div className="space-y-3">
      {/* Browser */}
      {!isMobile ? (
        <>
          <div className="space-y-2">
            <span className="text-sm font-semibold text-foreground tracking-tight">{t('editor.settings.browser')}</span>
            <div className="space-y-1.5">
              <Label className="text-[11px] text-muted-foreground">{t('editor.settings.engine')}</Label>
              <Select
                value={browser ?? ''}
                onValueChange={(val) => handleSet(['use', 'browser', 'name'], val || undefined)}
              >
                <SelectTrigger className="w-full h-7 text-xs">
                  <SelectValue placeholder={ih(t, g?.browser?.name ?? 'chromium')} />
                </SelectTrigger>
                <SelectContent>
                  {BROWSERS.map((b) => (
                    <SelectItem key={b.value} value={b.value}>{b.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label className="text-[11px] text-muted-foreground">{REMOTES_COPY.runsOnLabel}</Label>
              <Select
                value={remote ?? INHERIT_ENTRY}
                onValueChange={(val) => handleSet(['use', 'browser', 'remote'], val === INHERIT_ENTRY ? undefined : val)}
              >
                <SelectTrigger className="w-full h-7 text-xs">
                  <SelectValue placeholder={inheritedPlace} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={INHERIT_ENTRY}>{inheritedPlace}</SelectItem>
                  <SelectItem value="local">{REMOTES_COPY.thisMachine}</SelectItem>
                  {remotes.map(({ name, protocol }) => (
                    <SelectItem key={name} value={name}><RemoteChoice name={name} protocol={protocol} /></SelectItem>
                  ))}
                  {unlistedRemote !== undefined && (
                    <SelectItem value={unlistedRemote}>
                      {detailsLoading ? <RemoteName name={unlistedRemote} /> : <RemoteUnlistedChoice name={unlistedRemote} />}
                    </SelectItem>
                  )}
                </SelectContent>
              </Select>
              {unlistedRemote !== undefined && !detailsLoading && (
                <p data-remote-pick-unlisted className="text-[11px] text-destructive">
                  {remotePickNotListedParts(<RemoteName key="name" name={unlistedRemote} />)}
                </p>
              )}
              {isTest && (
                <p className="text-[11px] text-muted-foreground">{REMOTES_COPY.suiteWinsHint}</p>
              )}
            </div>
            <div className="flex items-center justify-between">
              <Label className="text-[11px] text-muted-foreground">{t('editor.settings.headless')} {headless === undefined && <span className="text-muted-foreground/50">{ihBool(t, gHeadless)}</span>}</Label>
              <Switch
                checked={headless ?? gHeadless ?? true}
                onCheckedChange={(checked) => handleBoolSet(['use', 'browser', 'headless'], checked, gHeadless)}
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-0.5">
                <Label className="text-[11px] text-muted-foreground">{t('editor.settings.viewportWidth')}</Label>
                <Input
                  type="number"
                  value={viewportWidth ?? ''}
                  onChange={(e) => handleSet(['use', 'browser', 'viewport', 'width'], e.target.value ? Number(e.target.value) : undefined)}
                  placeholder={ih(t, g?.browser?.viewport?.width ?? 1280)}
                  className="h-7 text-xs"
                />
              </div>
              <div className="space-y-0.5">
                <Label className="text-[11px] text-muted-foreground">{t('editor.settings.viewportHeight')}</Label>
                <Input
                  type="number"
                  value={viewportHeight ?? ''}
                  onChange={(e) => handleSet(['use', 'browser', 'viewport', 'height'], e.target.value ? Number(e.target.value) : undefined)}
                  placeholder={ih(t, g?.browser?.viewport?.height ?? 720)}
                  className="h-7 text-xs"
                />
              </div>
            </div>
          </div>
          <Separator />
        </>
      ) : (
        <>
          <div className="space-y-1 opacity-50">
            <span className="text-sm font-semibold text-foreground tracking-tight">{t('editor.settings.browser')}</span>
            <p className="text-[11px] text-muted-foreground">{t('editor.settings.notForMobile')}</p>
          </div>
          <Separator />
        </>
      )}

      {!isMobile ? (
        <>
          <div className="space-y-2">
            <span className="text-sm font-semibold text-foreground tracking-tight">{t('editor.settings.authState.title')}</span>
            <div className="space-y-0.5">
              <Label htmlFor="auth-state-name" className="text-[11px] text-muted-foreground">{t('editor.settings.authState.name')}</Label>
              <Input
                id="auth-state-name"
                value={draftAuthStateName}
                onChange={(e) => handleAuthStateNameChange(e.target.value)}
                placeholder="demo-acc"
                className="h-7 text-xs font-mono"
              />
              {authStateNameInvalid ? (
                <p className="text-[11px] text-destructive">{t('editor.settings.authState.nameInvalid')}</p>
              ) : null}
            </div>
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="auth-state-load" className="text-[11px] text-muted-foreground">{t('editor.settings.authState.load')}</Label>
              <Switch
                id="auth-state-load"
                checked={authStateControlsEnabled ? authStateLoad : true}
                disabled={!authStateControlsEnabled}
                onCheckedChange={handleAuthStateLoadChange}
              />
            </div>
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="auth-state-capture" className="text-[11px] text-muted-foreground">{t('editor.settings.authState.capture')}</Label>
              <Switch
                id="auth-state-capture"
                checked={authStateControlsEnabled ? authStateCapture : false}
                disabled={!authStateControlsEnabled}
                onCheckedChange={handleAuthStateCaptureChange}
              />
            </div>
            {authStateControlsEnabled && authStateCapture ? (
              <>
                <p className="text-[11px] text-muted-foreground">
                  {authStateLoad
                    ? t('editor.settings.authState.loadThenReplace')
                    : t('editor.settings.authState.startThenSave')}
                </p>
                <p className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-700 dark:text-amber-300">
                  {t('editor.settings.authState.captureWarning')}
                </p>
              </>
            ) : null}
          </div>
          <Separator />
        </>
      ) : parsedAuthState.present ? (
        <>
          <div className="space-y-1 opacity-70">
            <span className="text-sm font-semibold text-foreground tracking-tight">{t('editor.settings.authState.title')}</span>
            <p className="text-[11px] text-muted-foreground">
              {t('editor.settings.authState.notForMobile')}
            </p>
          </div>
          <Separator />
        </>
      ) : null}

      {isMobile ? (
        <>
          <div className="space-y-2">
            <span className="text-sm font-semibold text-foreground tracking-tight">{t('editor.settings.mobile.title')}</span>
            <div className="space-y-0.5">
              <Label className="text-[11px] text-muted-foreground">{t('editor.settings.mobile.device')}</Label>
              <Input
                value={device ?? ''}
                onChange={(e) => handleSet(['use', 'device'], e.target.value || undefined)}
                placeholder={mobileDevicePlaceholder}
                className="h-7 text-xs"
              />
            </div>
            <div className="space-y-0.5">
              <Label className="text-[11px] text-muted-foreground">{t('editor.settings.mobile.appState')}</Label>
              <Select
                value={appState ?? ''}
                onValueChange={(val) => handleAppStateSet(val as MobileAppState)}
              >
                <SelectTrigger className="w-full h-7 text-xs">
                  <SelectValue placeholder={inheritedAppStateLabel(t, gAppState)} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="preserve">{t('editor.settings.mobile.preserve')}</SelectItem>
                  <SelectItem value="reset">{t('editor.settings.mobile.reset')}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <Separator />
        </>
      ) : null}

      {/* Timeouts */}
      <div className="space-y-2">
        <span className="text-sm font-semibold text-foreground tracking-tight">{t('editor.settings.timeouts')}</span>
        <div className="grid grid-cols-3 gap-2">
          <div className="space-y-0.5">
            <Label className="text-[11px] text-muted-foreground">{t('editor.settings.timeout.step')}</Label>
            <Input
              value={stepTimeout ?? ''}
              onChange={(e) => handleSet(['use', 'timeout', 'step'], e.target.value || undefined)}
              placeholder={ih(t, g?.timeout?.step ?? '30s')}
              className="h-7 text-xs"
            />
          </div>
          <div className="space-y-0.5">
            <Label className="text-[11px] text-muted-foreground">{t('editor.settings.timeout.test')}</Label>
            <Input
              value={testTimeout ?? ''}
              onChange={(e) => handleSet(['use', 'timeout', 'test'], e.target.value || undefined)}
              placeholder={ih(t, g?.timeout?.test ?? '5m')}
              className="h-7 text-xs"
            />
          </div>
          <div className="space-y-0.5">
            <Label className="text-[11px] text-muted-foreground">{t('editor.settings.timeout.navigation')}</Label>
            <Input
              value={navTimeout ?? ''}
              onChange={(e) => handleSet(['use', 'timeout', 'navigation'], e.target.value || undefined)}
              placeholder={ih(t, g?.timeout?.navigation ?? '2m')}
              className="h-7 text-xs"
            />
          </div>
        </div>
      </div>

      <Separator />

      {/* Agent */}
      <div className="space-y-2">
        <span className="text-sm font-semibold text-foreground tracking-tight">{t('editor.settings.agent')}</span>
        <div className="grid grid-cols-3 gap-2">
          <WholeNumberInput
            label={t('editor.settings.maxActions')}
            value={plannerMaxActions}
            onCommit={(value) => handleSet(['use', 'planner', 'maxActions'], value)}
            placeholder={ih(t, g?.planner?.maxActions ?? DEFAULT_PLANNER_LIMITS.maxActions)}
          />
          <WholeNumberInput
            label={t('editor.settings.plannerCalls')}
            value={plannerMaxPlanningTurns}
            onCommit={(value) => handleSet(['use', 'planner', 'maxPlanningTurns'], value)}
            placeholder={ih(t, g?.planner?.maxPlanningTurns ?? DEFAULT_PLANNER_LIMITS.maxPlanningTurns)}
          />
          <div className="space-y-0.5">
            <Label className="text-[11px] text-muted-foreground">{t('editor.settings.prevSteps')}</Label>
            <Input
              type="number"
              min={0}
              value={plannerPrevStepCount ?? ''}
              onChange={(e) => handleSet(['use', 'planner', 'previousStepCount'], e.target.value ? Number(e.target.value) : undefined)}
              placeholder={ih(t, g?.planner?.previousStepCount ?? 3)}
              className="h-7 text-xs"
            />
          </div>
        </div>
      </div>

      <Separator />

      {/* Log Capture */}
      <div className="space-y-2">
        <span className="text-sm font-semibold text-foreground tracking-tight">{t('editor.settings.logCapture')}</span>
        <div className="flex items-center justify-between">
          <Label className="text-[11px] text-muted-foreground">{t('editor.settings.console')} {logConsole === undefined && <span className="text-muted-foreground/50">{ihBool(t, gLogConsole)}</span>}</Label>
          <Switch
            checked={logConsole ?? gLogConsole ?? false}
            onCheckedChange={(checked) => handleBoolSet(['use', 'logCapture', 'console'], checked, gLogConsole)}
          />
        </div>
        <div className="flex items-center justify-between">
          <Label className="text-[11px] text-muted-foreground">{t('editor.settings.network')} {logNetwork === undefined && <span className="text-muted-foreground/50">{ihBool(t, gLogNetwork)}</span>}</Label>
          <Switch
            checked={logNetwork ?? gLogNetwork ?? false}
            onCheckedChange={(checked) => handleBoolSet(['use', 'logCapture', 'network'], checked, gLogNetwork)}
          />
        </div>
      </div>

      <Separator />

      {/* LLM */}
      <div className="space-y-2">
        <span className="text-sm font-semibold text-foreground tracking-tight">LLM</span>
        <div className="space-y-0.5">
          <Label className="text-[11px] text-muted-foreground">{t('editor.settings.llmConfig')}</Label>
          <Input
            value={llm ?? ''}
            onChange={(e) => handleSet(['use', 'llm'], e.target.value || undefined)}
            placeholder={ih(t, g?.llm ?? 'default')}
            className="h-7 text-xs"
          />
        </div>
      </div>

      <Separator />

      {/* Execution */}
      <div className="space-y-2">
        <span className="text-sm font-semibold text-foreground tracking-tight">{t('editor.settings.execution')}</span>
        <div className="flex items-center justify-between">
          <Label className="text-[11px] text-muted-foreground">{t('editor.settings.parallel')} {parallel === undefined && <span className="text-muted-foreground/50">{ihBool(t, gParallel)}</span>}</Label>
          <Switch
            checked={parallel ?? gParallel ?? false}
            onCheckedChange={(checked) => handleBoolSet(['use', 'parallel'], checked, gParallel)}
          />
        </div>
        <div className="grid grid-cols-2 gap-2">
          <WholeNumberInput
            label={t('editor.settings.retries')}
            value={retries}
            onCommit={(value) => handleSet(['use', 'retries'], value)}
            placeholder={ih(t, g?.retries ?? 0)}
            min={0}
          />
          {isTest && (
            <p className="col-span-2 text-[11px] text-muted-foreground">{t('editor.settings.retriesSuiteHint')}</p>
          )}
        </div>
        <div className="space-y-0.5">
          <Label htmlFor={videoId} className="text-[11px] text-muted-foreground">{t('editor.settings.video')}</Label>
          <Select
            value={video ?? INHERIT_ENTRY}
            onValueChange={(val) => handleSet(['use', 'video'], val === INHERIT_ENTRY ? undefined : val)}
          >
            <SelectTrigger id={videoId} className="w-full h-7 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={INHERIT_ENTRY}>{inheritedVideo}</SelectItem>
              {VIDEO_MODES.map((mode) => (
                <SelectItem key={mode} value={mode}>{videoLabel(t, mode)}</SelectItem>
              ))}
              {unlistedVideo !== undefined && (
                <SelectItem value={unlistedVideo}>{unlistedVideo}</SelectItem>
              )}
            </SelectContent>
          </Select>
        </div>
      </div>
    </div>
  )
}
