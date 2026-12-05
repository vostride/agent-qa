import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { DashboardDatabase } from '@vostride/agent-qa-dashboard'
import { generateRunId, generateTestId } from '@vostride/agent-qa-ids'
import { FsEvidenceArtifactStore, FsHandoffStore } from '@vostride/agent-qa-runner-local'
import { CURRENT_HANDOFF_SCHEMA_VERSION, RUN_EVIDENCE_DOCUMENT_SCHEMA_VERSION } from '@vostride/agent-qa-schema'
import type {
  CompletedRunHandoff, EvidenceDocument, PerTestOutcome, RunOverviewProjection,
} from '@vostride/agent-qa-schema'
import { Command } from 'commander'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createRunsCommand, renderMarkOutcome } from '../commands/runs.js'
import { renderRunList, renderRunOverview } from '../commands/runs-read.js'

const CRAFTED_NAME = '##[error]x ::set-output name=x::y'
const PAIR = /^::stop-commands::([0-9a-f]{32})\n[\s\S]*\n::\1::\n$/u

const roots: string[] = []

afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function project(extraTests: readonly PerTestOutcome[] = []): { configPath: string; runId: string } {
  const root = mkdtempSync(join(tmpdir(), 'agent-qa-runs-read-output-'))
  roots.push(root)
  const configPath = join(root, 'agent-qa.config.yaml')
  writeFileSync(configPath, 'workspace:\n  testMatch: [tests/**/*.yaml]\n  suiteMatch: [suites/**/*.suite.yaml]\n'
    + '  hooksFile: hooks.yaml\n  envFile: .env\n  secretsFile: .env.secrets.local\n'
    + 'use:\n  mobile:\n    appState: preserve\n')
  writeFileSync(join(root, '.env.secrets.local'), '')
  const runId = generateRunId()
  const handoff: CompletedRunHandoff = {
    schemaVersion: CURRENT_HANDOFF_SCHEMA_VERSION,
    runId: runId as CompletedRunHandoff['runId'],
    scope: { tier: 'product', key: 'shop' },
    buildOrdinal: 1,
    executionContext: 'local-headless',
    aggregateVerdict: 'failed',
    configDigests: { suiteConfigDigest: 'suite', testConfigDigest: 'test' },
    startedAt: 50,
    endedAt: 100,
    tests: [{
      testId: generateTestId(), testName: CRAFTED_NAME, filePath: 'tests/crafted.yaml', testIndex: 0,
      outcome: 'failed', steps: [],
    } as unknown as PerTestOutcome, ...extraTests],
  }
  new FsHandoffStore({ root: join(root, '.agent-qa'), runId }).save(handoff)
  return { configPath, runId }
}

interface Invocation {
  stdout: string
  stderr: string
  writes: string[]
  errorWrites: string[]
  exitCode: number | string | undefined
}

async function runs(configPath: string, args: readonly string[]): Promise<Invocation> {
  const stdout: string[] = []
  const stderr: string[] = []
  const writes: string[] = []
  const log = vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => {
    stdout.push(values.map(String).join(' '))
  })
  const error = vi.spyOn(console, 'error').mockImplementation((...values: unknown[]) => {
    stderr.push(values.map(String).join(' '))
  })
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    writes.push(String(chunk))
    return true
  })
  const errorWrites: string[] = []
  const errorWrite = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    errorWrites.push(String(chunk))
    return true
  })
  const priorExit = process.exitCode
  process.exitCode = undefined
  try {
    const program = new Command()
      .option('--config <path>', 'config file path')
      .addCommand(createRunsCommand())
    program.exitOverride()
    await program.parseAsync(['node', 'agent-qa', '--config', configPath, 'runs', ...args])
    return {
      stdout: stdout.join('\n'),
      stderr: stderr.join('\n'),
      writes,
      errorWrites,
      exitCode: process.exitCode,
    }
  } finally {
    process.exitCode = priorExit
    log.mockRestore()
    error.mockRestore()
    write.mockRestore()
    errorWrite.mockRestore()
  }
}

describe('agent-qa runs output under GitHub Actions', () => {
  it('runs list prints what a run recorded as text inside one stop-commands pair', async () => {
    const { configPath } = project()
    const plain = await runs(configPath, ['list'])
    expect(plain.stdout).toContain(CRAFTED_NAME)
    vi.stubEnv('GITHUB_ACTIONS', 'true')

    const invocation = await runs(configPath, ['list'])

    expect(invocation.stdout).toBe('')
    expect(invocation.writes).toHaveLength(1)
    expect(invocation.writes[0]).toMatch(PAIR)
    expect(invocation.writes[0]).toContain(`\n${plain.stdout}\n`)
  })

  it('runs list --json carries no # and parses back to the same runs', async () => {
    const { configPath } = project()
    const plain = await runs(configPath, ['list', '--json'])
    expect(plain.stdout).toContain('#')
    vi.stubEnv('GITHUB_ACTIONS', 'true')

    const invocation = await runs(configPath, ['list', '--json'])

    expect(invocation.writes).toEqual([])
    expect(invocation.stdout).not.toContain('#')
    expect(JSON.parse(invocation.stdout)).toEqual(JSON.parse(plain.stdout))
  })

  it('a read failure prints its message inside a pair', async () => {
    const { configPath } = project()
    vi.stubEnv('GITHUB_ACTIONS', 'true')

    const invocation = await runs(configPath, ['overview', generateRunId()])

    expect(invocation.exitCode).toBe(1)
    expect(invocation.stderr).toBe('')
    expect(invocation.writes).toHaveLength(1)
    expect(invocation.writes[0]).toMatch(PAIR)
    expect(invocation.writes[0]).toContain('agent-qa runs overview: ')
  })

  it('a read failure under --json stays on stderr inside its pair, leaving stdout to the data', async () => {
    const { configPath } = project()
    vi.stubEnv('GITHUB_ACTIONS', 'true')

    const invocation = await runs(configPath, ['overview', generateRunId(), '--json'])

    expect(invocation.exitCode).toBe(1)
    expect(invocation.writes).toEqual([])
    expect(invocation.stdout).toBe('')
    expect(invocation.stderr).toBe('')
    expect(invocation.errorWrites).toHaveLength(1)
    expect(invocation.errorWrites[0]).toMatch(PAIR)
  })

  it('a refused evidence flag under --json stays off stdout', async () => {
    const { configPath, runId } = project()
    vi.stubEnv('GITHUB_ACTIONS', 'true')

    const invocation = await runs(configPath, ['evidence', runId, '--json'])

    expect(invocation.exitCode).toBe(1)
    expect(invocation.writes).toEqual([])
    expect(invocation.stdout).toBe('')
    expect(invocation.stderr).toBe('')
    expect(invocation.errorWrites).toHaveLength(1)
    expect(invocation.errorWrites[0]).toMatch(PAIR)
    expect(invocation.errorWrites[0]).toContain('agent-qa runs evidence: name a document')
  })

  it('runs mark prints its outcome inside a pair and its --json receipt unwrapped', async () => {
    const { configPath } = project()
    const missing = generateRunId()
    vi.stubEnv('GITHUB_ACTIONS', 'true')

    const human = await runs(configPath, ['mark', missing, '--kind', 'false-fail'])
    const json = await runs(configPath, ['mark', missing, '--kind', 'false-fail', '--json'])

    expect(human.stdout).toBe('')
    expect(human.writes).toHaveLength(1)
    expect(human.writes[0]).toMatch(PAIR)
    expect(human.writes[0]).toContain(`run not found: ${missing}`)
    expect(json.writes).toEqual([])
    expect(JSON.parse(json.stdout)).toMatchObject({ runId: missing })
  })
})

describe('agent-qa runs output off GitHub Actions', () => {
  it('prints the rendered list and the plain JSON exactly as before', async () => {
    const { configPath } = project()

    const human = await runs(configPath, ['list'])
    const json = await runs(configPath, ['list', '--json'])

    expect(human.writes).toEqual([])
    expect(json.writes).toEqual([])
    const rows = JSON.parse(json.stdout) as Parameters<typeof renderRunList>[0]
    expect(human.stdout).toBe(renderRunList(rows, false))
    expect(json.stdout).toBe(JSON.stringify(rows, null, 2))
  })

  it('prints a mark outcome through its renderer', async () => {
    const { configPath } = project()
    const missing = generateRunId()

    const human = await runs(configPath, ['mark', missing, '--kind', 'false-fail'])
    const json = await runs(configPath, ['mark', missing, '--kind', 'false-fail', '--json'])

    expect(human.writes).toEqual([])
    expect(human.stdout).toBe(renderMarkOutcome(JSON.parse(json.stdout)))
    expect(json.stdout).toBe(JSON.stringify(JSON.parse(json.stdout)))
  })
})

describe('agent-qa runs evidence --attempt', () => {
  const address = ['--test', '0', '--step', '0', '--kind', 'console', '--json']
  const recorded: Extract<EvidenceDocument, { kind: 'console' }> = {
    schemaVersion: RUN_EVIDENCE_DOCUMENT_SCHEMA_VERSION, kind: 'console',
    records: [{ level: 'error', text: 'the first attempt failed here', timestamp: 1 }],
  }

  // Test 0 ran twice: its first attempt recorded a console document at step 0, its second none.
  function retriedProject(): { configPath: string; runId: string } {
    const { configPath, runId } = project()
    const agentQaRoot = join(dirname(configPath), '.agent-qa')
    const ref = new FsEvidenceArtifactStore({ root: agentQaRoot, runId: runId as CompletedRunHandoff['runId'] })
      .persistEvidenceDocument(recorded)
    const db = new DashboardDatabase({ dbPath: join(agentQaRoot, 'runs.db') })
    try {
      db.insertRun({ id: runId, name: 'Retried', status: 'failed', duration: 1,
        startedAt: new Date(50).toISOString(), endedAt: new Date(100).toISOString() })
      db.upsertRunMember({ runId, testIndex: 0, name: 'retried', totalSteps: 1, outcome: 'failed' })
      const absent = <K extends 'console' | 'network' | 'a11y' | 'variables'>(kind: K) =>
        ({ kind, state: 'absent' as const, reason: 'empty' as const })
      for (const attempt of [0, 1]) {
        db.upsertRunMemberAttempt({ runId, testIndex: 0, attempt, outcome: 'failed' })
        db.insertRunStep({ runId, testIndex: 0, attempt, stepIndex: 0, cacheStatus: 'miss', verifierVerdict: null,
          selfHealOccurred: false, briefDigest: '', status: 'failed', evidence: {
            console: attempt === 0
              ? { kind: 'console', state: 'present', ref: ref as never, counts: { total: 1, errors: 1, warnings: 0 } }
              : absent('console'),
            network: absent('network'), a11y: absent('a11y'), variables: absent('variables'),
          } })
      }
    } finally {
      db.close()
    }
    return { configPath, runId }
  }

  it('--attempt 1 reads the first attempt\'s evidence, attempt 0 to the function layer', async () => {
    const { configPath, runId } = retriedProject()

    const invocation = await runs(configPath, ['evidence', runId, ...address, '--attempt', '1'])

    expect(JSON.parse(invocation.stdout)).toMatchObject({
      address: { runId, testIndex: 0, stepIndex: 0, attempt: 0 }, outcome: 'ready', document: recorded,
    })
    expect(invocation.exitCode).toBeUndefined()
  })

  it('without --attempt the read names no attempt and answers for the last attempt', async () => {
    const { configPath, runId } = retriedProject()

    const invocation = await runs(configPath, ['evidence', runId, ...address])

    const result = JSON.parse(invocation.stdout) as { address: object }
    expect(result).toMatchObject({ outcome: 'absent', evidence: { kind: 'console', reason: 'empty' } })
    expect(result.address).not.toHaveProperty('attempt')
  })

  it('--attempt 3 names an attempt the run does not hold, and the address is not found', async () => {
    const { configPath, runId } = retriedProject()

    const invocation = await runs(configPath, ['evidence', runId, ...address, '--attempt', '3'])

    expect(JSON.parse(invocation.stdout)).toMatchObject({ address: { attempt: 2 }, outcome: 'read-error', code: 'address-not-found' })
    expect(invocation.exitCode).toBe(1)
  })

  it('the text line names the attempt as a person counts it', async () => {
    const { configPath, runId } = retriedProject()

    const invocation = await runs(configPath, ['evidence', runId, '--test', '0', '--step', '0', '--kind', 'console', '--attempt', '2'])

    expect(invocation.stdout).toBe(`console evidence · run ${runId} · test 0 · step 0 · attempt 2 · absent (empty)`)
  })

  it.each(['0', '1.5', 'one', '-1', ''])('--attempt %j is refused before any read, saying the first attempt is 1', async value => {
    const { configPath, runId } = project()

    const invocation = await runs(configPath, ['evidence', runId, ...address, `--attempt=${value}`])

    expect(invocation.exitCode).toBe(1)
    expect(invocation.stdout).toBe('')
    expect(invocation.stderr).toBe(`agent-qa runs evidence: --attempt takes a whole number from 1, not ${JSON.stringify(value)}: the first attempt is 1`)
  })
})

describe('agent-qa runs overview with an infrastructure outcome', () => {
  const infrastructure = {
    cause: 'session-unavailable' as const,
    message: 'no browser could be started',
    remote: { name: 'grid', protocol: 'webdriver', origin: 'https://grid.example.test' },
  }
  const refused = (): PerTestOutcome => ({
    testId: generateTestId(), testName: 'never starts', filePath: 'tests/start.yaml', testIndex: 1,
    outcome: 'failed', steps: [], infrastructure,
  })

  it('ends the test line with the cause and prints the message on the line beneath', async () => {
    const test = refused()
    const { configPath, runId } = project([test])

    const lines = (await runs(configPath, ['overview', runId])).stdout.split('\n')

    const at = lines.indexOf(`Test 1 · ${test.testId} · never starts · failed · infrastructure: session-unavailable`)
    expect(at).toBeGreaterThan(0)
    expect(lines[at + 1]).toBe('  no browser could be started')
    expect(lines.join('\n')).not.toContain('grid.example.test')
  })

  it('prints no infrastructure label or message line for a test without the outcome', async () => {
    const { configPath, runId } = project([refused()])

    const { stdout } = await runs(configPath, ['overview', runId, '--json'])
    const testId = (JSON.parse(stdout) as { tests: { testId: string }[] }).tests[0]!.testId
    const lines = (await runs(configPath, ['overview', runId])).stdout.split('\n')

    const at = lines.indexOf(`Test 0 · ${testId} · ${CRAFTED_NAME} · failed`)
    expect(at).toBeGreaterThan(0)
    expect(lines[at + 1]).toBe('')
  })

  it('runs overview --json carries the outcome on that test only', async () => {
    const { configPath, runId } = project([refused()])

    const { stdout } = await runs(configPath, ['overview', runId, '--json'])
    const tests = (JSON.parse(stdout) as { tests: Record<string, unknown>[] }).tests

    expect('infrastructure' in tests[0]!).toBe(false)
    expect(tests[1]!.infrastructure).toEqual(infrastructure)
  })
})

describe('agent-qa runs overview prints each attempt', () => {
  const firstSha = 'a'.repeat(64)
  const secondSha = 'b'.repeat(64)
  const video = (sha: string) => ({
    state: 'present' as const,
    ref: { id: `recording:${sha}` as const, sha },
    contentType: 'video/webm' as const,
    byteLength: 2048,
  })
  const step = (stepIndex: number, stepText: string, pass: boolean) => ({
    stepIndex,
    stepText,
    cacheStatus: 'miss',
    servedBrief: {
      scope: { tier: 'product', key: 'shop' }, asOfBuild: 1, budget: 400, truncation: '',
      channel1: [], channel2: [], channel3: [], briefDigest: `brief-${String(stepIndex)}`,
    },
    subActions: [],
    verifierVerdict: { pass, reasoning: 'r' },
  }) as unknown as PerTestOutcome['steps'][number]
  const retried = (attempts: NonNullable<PerTestOutcome['attempts']>): PerTestOutcome => ({
    testId: generateTestId(), testName: 'checks out', filePath: 'tests/checkout.yaml', testIndex: 1,
    outcome: 'passed', steps: [step(0, 'Open the shop', true)], attempts,
  })

  const plain: RunOverviewProjection = {
    runId: 'r_plain',
    scope: { tier: 'product', key: 'shop' },
    recordedTargets: { status: 'recorded', names: ['example-web'] },
    aggregateVerdict: 'failed',
    buildOrdinal: 3,
    startedAt: 1_000,
    endedAt: 9_000,
    tests: [{
      testIndex: 0,
      testId: 't_plain',
      name: { text: 'checks out' },
      outcome: 'failed',
      infrastructure: { cause: 'session-unavailable', message: 'no browser\ncould start' },
      recording: { state: 'present', address: { runId: 'r_plain', sha: firstSha },
        contentType: 'video/webm', byteLength: 2048 },
      steps: [{ stepIndex: 0, label: { text: 'Open the shop' }, status: 'failed',
        capture: { state: 'unavailable' }, knowledge: { state: 'unavailable' } }],
    }],
    learned: {
      knowledgeStore: 'unbound',
      curation: { status: 'pending' },
      snapshot: { state: 'not-recorded' },
      changes: [],
    },
  }

  it('prints each attempt of a retried test under its line: outcome, failed step, sentence and recording', async () => {
    const test = retried([
      { attempt: 0, outcome: 'failed', failureSummary: 'The total read 0.\nExpected 12.',
        recording: video(firstSha),
        steps: [step(0, 'Open the shop', true), step(1, 'Add the mug', true),
          step(2, 'Check the total', false)] },
      { attempt: 1, outcome: 'passed', recording: video(secondSha) },
    ])
    const { configPath, runId } = project([test])

    const lines = (await runs(configPath, ['overview', runId])).stdout.split('\n')

    const at = lines.indexOf(`Test 1 · ${test.testId} · checks out · passed`)
    expect(at).toBeGreaterThan(0)
    expect(lines.slice(at + 1, at + 8)).toEqual([
      '  attempt 1 · failed',
      '    step 2: Check the total',
      '    The total read 0. Expected 12.',
      `    recording ${firstSha} · video/webm · 2048 bytes`,
      '  attempt 2 · passed',
      `    recording ${secondSha} · video/webm · 2048 bytes`,
      '  step 0 · Open the shop · no status',
    ])
  })

  it('prints each attempt that ended on infrastructure with its cause and its message beneath', async () => {
    const test = retried([
      { attempt: 0, outcome: 'failed', steps: [],
        infrastructure: { cause: 'session-disconnected', message: 'the grid\ndropped the session' } },
      { attempt: 1, outcome: 'passed' },
    ])
    const { configPath, runId } = project([test])

    const lines = (await runs(configPath, ['overview', runId])).stdout.split('\n')

    const at = lines.indexOf('  attempt 1 · failed · infrastructure: session-disconnected')
    expect(at).toBeGreaterThan(0)
    expect(lines.slice(at + 1, at + 3)).toEqual(['    the grid dropped the session', '  attempt 2 · passed'])
  })

  it('prints each attempt only where a test has them: a test with none prints the whole output as before', () => {
    expect(renderRunOverview(plain)).toBe([
      'Run r_plain · failed · example-web · build 3',
      'Started 1970-01-01T00:00:01.000Z · ended 1970-01-01T00:00:09.000Z',
      '',
      'Test 0 · t_plain · checks out · failed · infrastructure: session-unavailable',
      '  no browser could start',
      `  recording ${firstSha} · video/webm · 2048 bytes`,
      '  step 0 · Open the shop · failed',
      '    capture unavailable',
      '',
      'Learned: snapshot not recorded · curation pending',
    ].join('\n'))
  })

  it('prints each attempt in --json unchanged, numbered from 0', async () => {
    const { configPath, runId } = project([retried([
      { attempt: 0, outcome: 'failed', steps: [step(0, 'Open the shop', false)] },
      { attempt: 1, outcome: 'passed' },
    ])])

    const { stdout } = await runs(configPath, ['overview', runId, '--json'])
    const tests = (JSON.parse(stdout) as RunOverviewProjection).tests

    expect('attempts' in tests[0]!).toBe(false)
    expect(tests[1]!.attempts?.map(entry => [entry.attempt, entry.outcome])).toEqual([
      [0, 'failed'], [1, 'passed'],
    ])
    expect(tests[1]!.attempts?.[0]?.failedStep).toEqual({ stepIndex: 0, text: { text: 'Open the shop' } })
  })
})
