import { existsSync } from 'node:fs'
import { mkdtempDisposable, readFile, readdir, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Replacement } from '@vostride/protocol/facts'
import { SessionResult } from '@vostride/protocol/session'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { z } from 'zod'
import { fakeClaude } from '../../../../tests/claude/fake.ts'
import { ask } from './ask.ts'
import type { Tool } from './tools.ts'

const question = {
  system: 'Use the catalogue.',
  request: 'Which pens are on the shelf?\nAll of them, please.',
  rounds: 12, seconds: 20, signal: new AbortController().signal,
}
const shape = z.strictObject({ pens: z.array(z.string()) })
const pens = { pens: ['ochre', 'navy'] }
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const shelf = (call: Tool['call']): Tool => ({
  name: 'shelf', description: 'Shows one shelf.', input: z.strictObject({ number: z.int() }), call,
})
const usage = { input_tokens: 20, output_tokens: 8 }
afterEach(() => vi.unstubAllEnvs())

describe('one question for Claude Code', () => {
  test('only the supplied tools, a picture and a list, in a fresh folder and without ambient keys or settings', async () => {
    await using folder = await mkdtempDisposable(join(tmpdir(), 'questions-'))
    await using fake = await fakeClaude(async ({ system, request, args, tools, init, call, finish }, expected) => {
      init()
      const { content } = await call('shelf', { number: 4 })
      const schema = JSON.parse(args[args.indexOf('--json-schema') + 1]!)
      const flags = ['NONESSENTIAL_TRAFFIC', 'ARTIFACT', 'ATTACHMENTS', 'CLAUDE_MDS'].map(name => 'CLAUDE_CODE_DISABLE_' + name)
      const allowed = new Set(['PATH', 'HOME', 'USER', 'TMPDIR', ...flags])
      if (process.platform === 'darwin') allowed.add('__CF_USER_TEXT_ENCODING')
      const checks = {
        system: system === expected.system,
        request: request === expected.request,
        tools: tools.join() === 'shelf',
        isolated: Object.keys(process.env).every((key) => allowed.has(key)),
        flags: flags.every(name => process.env[name] === '1'),
        folder: process.cwd().startsWith(expected.folder + '/'),
        args: JSON.stringify(args) === JSON.stringify([...expected.args, JSON.stringify(schema)]),
        schema: schema.$schema === 'http://json-schema.org/draft-07/schema#' && schema.additionalProperties === false,
        picture: content[1]?.type === 'image' && content[1]?.mimeType === 'image/png' && content[1]?.data === expected.png,
      }
      finish({ pens: content[0]!.text!.split(', '), checks }, {
        usage: { input_tokens: 21, output_tokens: 9, cache_read_input_tokens: 5, cache_creation_input_tokens: 6, other: 'private' },
      })
    }, {
      system: question.system, request: question.request, png, folder: await realpath(folder.path),
      args: ['-p', '--model', 'claude-opus-5-6', '--effort', 'medium', '--system-prompt', question.system, '--tools', '',
        '--strict-mcp-config', '--mcp-config', 'mcp.json', '--allowedTools', 'mcp__vostride', '--setting-sources', 'project',
        '--no-session-persistence', '--output-format', 'stream-json', '--verbose', '--max-turns', '12', '--json-schema'],
    })
    vi.stubEnv('PATH', fake.PATH)
    vi.stubEnv('TMPDIR', folder.path)
    for (const name of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'HTTP_PROXY', 'NODE_OPTIONS']) vi.stubEnv(name, 'unused')
    const calls: unknown[] = []
    let url = ''
    const tool = shelf(async (input, { id }) => {
      const config = join(folder.path, (await readdir(folder.path))[0]!, 'mcp.json')
      url = JSON.parse(await readFile(config, 'utf8')).mcpServers.vostride.url
      calls.push({ input, id })
      return { text: 'ochre, navy', pictures: [{ mimeType: 'image/png', data: png }] }
    })
    const checked = shape.extend({ checks: z.record(z.string(), z.boolean()) })
    expect(await ask({ ...question, tools: [tool], shape: checked })).toEqual({
      accepted: ['toolu_1'], rounds: 3, version: '2.1.358',
      answer: {
        ...pens,
        checks: { system: true, request: true, tools: true, isolated: true, flags: true, folder: true, args: true, schema: true, picture: true },
      },
      usage: { input_tokens: 21, output_tokens: 9, cache_read_input_tokens: 5, cache_creation_input_tokens: 6 },
    })
    expect(calls).toEqual([{ input: { number: 4 }, id: 'toolu_1' }])
    expect(await readdir(folder.path)).toEqual([])
    await expect(fetch(url)).rejects.toThrow()
  })

  test('a replacement reader returns its answer to the runner without any app tools', async () => {
    const answer = { answer: 'whole', why: 'Both checks cover every pen.' }
    await using fake = await fakeClaude(({ init, finish }, answer) => {
      init({ tools: ['StructuredOutput', 'EndConversation'], claude_code_version: '2.1.354' })
      finish(answer)
    }, answer)
    vi.stubEnv('PATH', fake.PATH)
    const result: SessionResult = await ask({ ...question, tools: [], shape: Replacement })
    expect(SessionResult.parse(result)).toEqual({ accepted: [], version: '2.1.354', rounds: 2, usage, answer })
  })

  test('a bad input and a refusal can be corrected. Only the accepted call counts, and the prose is discarded', async () => {
    await using fake = await fakeClaude(async ({ init, call, finish }) => {
      init()
      await call('shelf', { row: 2 })
      await call('shelf', { number: 2 })
      await call('shelf', { number: 3 })
      finish()
    })
    vi.stubEnv('PATH', fake.PATH)
    const calls: string[] = []
    const tool = shelf(async ({ number }, { id }) => {
      calls.push(id)
      return number === 3 ? { text: 'ochre' } : { refused: 'No shelf there' }
    })
    expect(await ask({ ...question, tools: [tool] })).toEqual({ accepted: ['toolu_3'], version: '2.1.358', rounds: 4, usage })
    expect(calls).toEqual(['toolu_2', 'toolu_3'])
  })

  test('a structured answer cannot stand in for a tool call', async () => {
    await using fake = await fakeClaude(({ init, finish }, answer) => {
      init()
      finish(answer)
    }, pens)
    vi.stubEnv('PATH', fake.PATH)
    expect(await ask({ ...question, tools: [shelf(async () => ({ text: 'ochre' }))], shape }))
      .toMatchObject({ accepted: [], reason: 'unusable', detail: expect.stringContaining('No tool call') })
  })

  test('a tool timed out in Claude even though the server sent its reply', async () => {
    await using fake = await fakeClaude(async ({ init, call, finish }, answer) => {
      init()
      await call('shelf', { number: 1 }, 'late', { is_error: true, content: 'Timed out' })
      finish(answer)
    }, pens)
    vi.stubEnv('PATH', fake.PATH)
    const result = await ask({ ...question, tools: [shelf(async () => ({ text: 'ochre' }))], shape })
    expect(result).toMatchObject({ accepted: ['late'], reason: 'unusable', detail: expect.stringContaining('tool result') })
    expect(result).not.toHaveProperty('answer')
  })

  test('a tool that threw cannot be made into a success by the client', async () => {
    await using fake = await fakeClaude(async ({ init, call, finish }) => {
      init()
      await call('shelf', { number: 1 }, 'lost', { is_error: false })
      finish()
    })
    vi.stubEnv('PATH', fake.PATH)
    const result = await ask({ ...question, tools: [shelf(async () => { throw new Error('private path') })] })
    expect(result).toMatchObject({ accepted: [], reason: 'unusable' })
    expect(JSON.stringify(result)).not.toContain('private')
  })

  test('a session that goes on after losing the connection to Claude keeps its answer', async () => {
    await using fake = await fakeClaude(async ({ init, send, call, finish }, answer) => {
      init()
      await call('shelf', { number: 1 }, 'before')
      send({
        type: 'assistant', error: 'server_error', api_error: 'connection_failed',
        message: { model: '<synthetic>', stop_reason: 'tool_use', content: [{ type: 'text', text: 'Connection lost mid-response.' }] },
      })
      send({ type: 'system', subtype: 'api_retry', error: 'unknown' })
      await call('shelf', { number: 2 }, 'after')
      finish(answer)
    }, pens)
    vi.stubEnv('PATH', fake.PATH)
    expect(await ask({ ...question, tools: [shelf(async () => ({ text: 'ochre' }))], shape }))
      .toEqual({ accepted: ['before', 'after'], version: '2.1.358', rounds: 4, usage, answer: pens })
  })

  test('an unavailable executable is distinct from a rejected question', async () => {
    await using folder = await mkdtempDisposable(join(tmpdir(), 'empty-'))
    vi.stubEnv('PATH', folder.path)
    expect(await ask({ ...question, tools: [], shape })).toMatchObject({ accepted: [], reason: 'not reachable', detail: expect.stringContaining('PATH') })
  })
})

describe('failures reported as success', () => {
  test.each([
    ['authentication_failed', undefined, 'api_error', 'refused', 'sign-in'],
    ['rate_limit', undefined, 'api_error', 'limit', 'usage limit'],
    ['server_error', 'connection_failed', 'api_error', 'not reachable', 'answer'],
    ['invalid_request', 'request_too_large', 'image_error', 'too long', 'too long'],
    ['invalid_request', undefined, 'prompt_too_long', 'too long', 'too long'],
    [undefined, undefined, 'max_turns', 'too long', 'turn limit'],
    [undefined, undefined, 'other', 'unusable', 'complete'],
  ])('%s, %s, %s', async (error, api_error, terminal_reason, reason, detail) => {
    await using fake = await fakeClaude(({ init, send }, failure) => {
      init()
      if (failure.error) send({
        type: 'assistant', error: failure.error, api_error: failure.api_error,
        message: { model: '<synthetic>', content: [{ type: 'text', text: 'private data' }] },
      })
      send({
        type: 'result', subtype: 'success', is_error: true, terminal_reason: failure.terminal_reason, result: 'private',
        num_turns: 1, usage: { input_tokens: 20, output_tokens: 8 }, structured_output: { pens: ['private'] },
      })
      process.exitCode = 1
    }, { error, api_error, terminal_reason })
    vi.stubEnv('PATH', fake.PATH)
    const result = await ask({ ...question, tools: [], shape })
    expect(result).toMatchObject({ version: '2.1.358', reason, detail: expect.stringContaining(detail), usage })
    expect(result).not.toHaveProperty('answer')
    expect(JSON.stringify(result)).not.toContain('private')
  })

  test.each([
    ['wrong type', { pens: 7 }],
    ['unknown field', { pens: [], more: 'private' }],
    ['missing answer', undefined],
  ])('a %s in the structured answer', async (_, answer) => {
    await using fake = await fakeClaude(({ init, finish }, answer) => {
      init()
      finish(answer)
    }, answer)
    vi.stubEnv('PATH', fake.PATH)
    const result = await ask({ ...question, tools: [], shape })
    expect(result).toMatchObject({ reason: 'unusable', detail: expect.stringContaining('format') })
    expect(result).not.toHaveProperty('answer')
  })

  test.each(['missing', 'refused', 'different', 'corrected'])('a %s structured submission', async (which) => {
    await using fake = await fakeClaude(({ init, send, finish }, which) => {
      init()
      if (which !== 'missing') {
        const block = { type: 'tool_use', name: 'StructuredOutput', id: 'first', input: { pens: ['ochre'] } }
        send({ type: 'assistant', message: { model: 'claude-opus-5-6', content: [block] } })
        send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'first', is_error: which !== 'different' }] } })
      }
      if (which === 'corrected') return finish({ pens: ['navy'] })
      send({
        type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', stop_reason: 'tool_use',
        num_turns: 2, usage: { input_tokens: 20, output_tokens: 8 }, structured_output: { pens: [which === 'different' ? 'navy' : 'ochre'] },
      })
    }, which)
    vi.stubEnv('PATH', fake.PATH)
    const result = await ask({ ...question, tools: [], shape })
    if (which === 'corrected') expect(result).toMatchObject({ answer: { pens: ['navy'] } })
    else expect(result).toMatchObject({ reason: 'unusable' })
  })

  test.each([
    ['an extra tool', { tools: ['mcp__vostride__shelf', 'Bash'] }],
    ['a missing tool', { tools: [] }],
    ['structured output without a schema', { tools: ['mcp__vostride__shelf', 'StructuredOutput'] }],
    ['an older version', { claude_code_version: '2.1.99' }],
    ['a fallback at startup', { model: 'other' }],
    ['a key instead of a sign-in', { apiKeySource: 'ANTHROPIC_API_KEY' }],
  ])('%s stops the session before any work', async (_, fields) => {
    await using fake = await fakeClaude(async ({ init, call, finish }, fields) => {
      init(fields)
      await call('shelf', { number: 1 })
      finish()
    }, fields)
    vi.stubEnv('PATH', fake.PATH)
    let calls = 0
    const result = await ask({ ...question, tools: [shelf(async () => ({ text: String(++calls) }))] })
    expect(result).toHaveProperty('reason')
    expect(calls).toBe(0)
  })

  test.each([
    ['model switched after startup', { type: 'assistant', message: { model: 'other', content: [] } }],
    ['unknown call', { type: 'assistant', message: { model: 'claude-opus-5-6', content: [{ type: 'tool_use', name: 'Read', input: {}, id: 'file' }] } }],
    ['unmatched result', { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'unknown' }] } }],
    ['invalid stream', { private: 'private' }],
  ])('%s followed by a valid answer', async (_, event) => {
    await using fake = await fakeClaude(({ init, send, finish }, event) => {
      init()
      send(event)
      finish({ pens: ['private'] })
    }, event)
    vi.stubEnv('PATH', fake.PATH)
    const result = await ask({ ...question, tools: [], shape })
    expect(result).toMatchObject({ reason: 'unusable' })
    expect(JSON.stringify(result)).not.toContain('private')
  })

  test.each([
    ['fallback in usage', { modelUsage: { other: {} } }],
    ['fallback behind the requested name', { modelUsage: { 'claude-opus-5-6': { canonicalModel: 'other' } } }],
    ['too many turns', { subtype: 'error_max_turns' }],
    ['refusal', { stop_reason: 'refusal' }],
    ['tool permission denied', { permission_denials: [{ tool_name: 'private' }] }],
    ['missing usage', { usage: null }],
    ['invalid rounds', { num_turns: -1 }],
    ['a late error', { is_error: true }],
  ])('%s on an apparently valid answer', async (_, fields) => {
    await using fake = await fakeClaude(({ init, finish }, fields) => {
      init()
      finish({ pens: ['private'] }, fields)
    }, fields)
    vi.stubEnv('PATH', fake.PATH)
    const result = await ask({ ...question, tools: [], shape })
    expect(result).toHaveProperty('reason')
    expect(JSON.stringify(result)).not.toContain('private')
  })

  test('the tool call named in a result must be the one that ran', async () => {
    await using fake = await fakeClaude(async ({ init, call, finish }) => {
      init()
      await call('shelf', { number: 1 }, 'first')
      await call('shelf', { number: 2 }, 'second', { tool_use_id: 'first' })
      finish()
    })
    vi.stubEnv('PATH', fake.PATH)
    const result = await ask({ ...question, tools: [shelf(async () => ({ text: 'ochre' }))] })
    expect(result).toMatchObject({ reason: 'unusable', accepted: ['first', 'second'] })
  })

  test('an earlier accepted call cannot hide one that has no result', async () => {
    await using fake = await fakeClaude(async ({ init, send, call, finish }) => {
      init()
      await call('shelf', { number: 1 }, 'first')
      const content = [{ type: 'tool_use', name: 'mcp__vostride__shelf', input: { number: 2 }, id: 'second' }]
      send({ type: 'assistant', message: { model: 'claude-opus-5-6', content } })
      finish()
    })
    vi.stubEnv('PATH', fake.PATH)
    const result = await ask({ ...question, tools: [shelf(async () => ({ text: 'ochre' }))] })
    expect(result).toMatchObject({ reason: 'unusable', accepted: ['first'] })
  })

  test.each([
    ['is reported as denied if Claude Code says so', 'second', 'denied permission'],
    ['stays unexplained if Claude Code denied another one', 'other', 'did not receive a tool result'],
    ['stays unexplained if Claude Code says nothing', undefined, 'did not receive a tool result'],
  ])('a call that failed before it reached its tool %s', async (_, denied, detail) => {
    await using fake = await fakeClaude(async ({ init, send, call, finish }, denied) => {
      init()
      await call('shelf', { number: 1 }, 'first')
      const content = [{ type: 'tool_use', name: 'mcp__vostride__shelf', input: { number: 2 }, id: 'second' }]
      send({ type: 'assistant', message: { model: 'claude-opus-5-6', content } })
      if (denied) send({ type: 'system', subtype: 'permission_denied', tool_name: 'mcp__vostride__shelf', tool_use_id: denied, message: 'private' })
      send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'second', is_error: true, content: 'private' }] } })
      finish()
    }, denied)
    vi.stubEnv('PATH', fake.PATH)
    const result = await ask({ ...question, tools: [shelf(async () => ({ text: 'ochre' }))] })
    expect(result).toMatchObject({ accepted: ['first'], reason: 'unusable', detail: expect.stringContaining(detail) })
    expect(JSON.stringify(result)).not.toContain('private')
  })

  test('an oversized event is stopped before the whole line arrives', async () => {
    await using fake = await fakeClaude(({ init, send, finish }) => {
      init()
      send({ type: 'assistant', content: 'x'.repeat(34_000_000) })
      finish({ pens: [] })
    })
    vi.stubEnv('PATH', fake.PATH)
    expect(await ask({ ...question, tools: [], shape })).toMatchObject({ reason: 'too long' })
  })

  test('a bad exit after a complete answer discards the answer', async () => {
    await using fake = await fakeClaude(({ init, finish }) => {
      init()
      finish({ pens: [] })
      process.stderr.write('private error')
      process.exitCode = 4
    })
    vi.stubEnv('PATH', fake.PATH)
    const result = await ask({ ...question, tools: [], shape })
    expect(result).toMatchObject({ reason: 'unusable', detail: expect.stringContaining('unsuccessfully') })
    expect(result).not.toHaveProperty('answer')
    expect(JSON.stringify(result)).not.toContain('private')
  })
})

describe('ending a session', () => {
  test('a cancelled question does not start Claude', async () => {
    const reason = new Error('The run ended')
    await expect(ask({ ...question, tools: [], shape, signal: AbortSignal.abort(reason) })).rejects.toBe(reason)
  })

  test('cancellation stops an outstanding call, lets Claude finish on SIGTERM and removes the private folder', async () => {
    await using folder = await mkdtempDisposable(join(tmpdir(), 'stop-'))
    const stopped = join(folder.path, 'stopped')
    await using fake = await fakeClaude(async ({ init, call }, stopped) => {
      const { writeFileSync } = await import('node:fs')
      process.once('SIGTERM', () => {
        writeFileSync(stopped, 'ended')
        process.exit(0)
      })
      init()
      // Keep the process alive if the cancelled call gets its reply before SIGTERM.
      setInterval(() => {}, 1000)
      await call('shelf', { number: 1 })
    }, stopped)
    vi.stubEnv('PATH', fake.PATH)
    vi.stubEnv('TMPDIR', folder.path)
    const run = new AbortController()
    const { promise: began, resolve } = Promise.withResolvers<AbortSignal>()
    const tool = shelf((_, { signal }) => {
      resolve(signal)
      return Promise.withResolvers<never>().promise
    })
    const result = ask({ ...question, tools: [tool], signal: run.signal })
    const pending = await began
    run.abort(new Error('No more questions'))
    await expect(result).rejects.toBe(run.signal.reason)
    expect(pending.aborted).toBe(true)
    expect(await readdir(folder.path)).toEqual(['stopped'])
  })

  test('cancellation still counts after success, even if Claude ignores SIGTERM', async () => {
    await using folder = await mkdtempDisposable(join(tmpdir(), 'late-'))
    const ready = join(folder.path, 'ready')
    await using fake = await fakeClaude(async ({ init, finish }, ready) => {
      const { renameSync, writeFileSync } = await import('node:fs')
      process.on('SIGTERM', () => writeFileSync(ready, 'stopping'))
      init()
      finish({ pens: [] })
      const pending = ready + '.tmp'
      writeFileSync(pending, String(process.pid))
      renameSync(pending, ready)
      setInterval(() => {}, 1000)
    }, ready)
    vi.stubEnv('PATH', fake.PATH)
    vi.stubEnv('TMPDIR', folder.path)
    const run = new AbortController()
    const result = ask({ ...question, tools: [], shape, signal: run.signal })
    await expect.poll(() => existsSync(ready), { timeout: 10_000 }).toBe(true)
    const pid = Number(await readFile(ready, 'utf8'))
    run.abort()
    await expect(result).rejects.toBe(run.signal.reason)
    expect(await readFile(ready, 'utf8')).toBe('stopping')
    expect(pid).toBeGreaterThan(0)
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    expect(await readdir(folder.path)).toEqual(['ready'])
  })

  test('a deadline also closes a silent process and removes its server', async () => {
    await using folder = await mkdtempDisposable(join(tmpdir(), 'late-'))
    await using fake = await fakeClaude(() => { setInterval(() => {}, 1000) })
    vi.stubEnv('PATH', fake.PATH)
    vi.stubEnv('TMPDIR', folder.path)
    expect(await ask({ ...question, tools: [], shape, seconds: 0.2 })).toMatchObject({ reason: 'too long', detail: expect.stringContaining('ran out of time') })
    expect(await readdir(folder.path)).toEqual([])
  })
})
