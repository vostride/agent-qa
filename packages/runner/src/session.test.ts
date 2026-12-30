import { existsSync } from 'node:fs'
import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { type Job, type ToolResult } from '@vostride/protocol/session'
import { codes } from '@vostride/protocol/talk'
import { describe, expect, test, vi } from 'vitest'
import { startSession } from './session.ts'

const signal = new AbortController().signal
const words = {
  seconds: 15, people: ['visitor'], request: 'Show every note.',
  messages: [{ from: 'message' as const, words: 'List notes' }], diff: '+list()', readme: [],
}
const discovery: Job = { ...words, mode: 'discover', brief: { related: ['private'], working: [], untried: [], diff: '' } }
const promise = {
  version: 1 as const, id: 'e', as: 'visitor', says: 'Every note appears', surface: 'page' as const,
  setup: 'Two notes', action: 'Open notes', sources: [{ from: 'request' as const, words: words.request }],
}
const recording = {
  version: 1 as const, expectation: 'e', steps: [{ as: 'visitor', do: 'open' as const, path: '/notes' }],
  readings: { notes: { as: 'visitor', lines: true as const } },
  checks: [{ id: 'list', reading: 'notes', equals: ['Paper', 'Ink'] }],
}
const challenge: Job = {
  ...words, mode: 'challenge', expectation: promise, check: 'list', recording,
  attempts: [{ id: 'a', purpose: 'first', build: 'after', steps: [], readings: [] }],
}
const picture = {
  mimeType: 'image/png' as const,
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
}

async function script(body: string) {
  await using opened = new AsyncDisposableStack()
  const folder = opened.use(await mkdtempDisposable(join(tmpdir(), 'reader-')))
  const entry = pathToFileURL(join(folder.path, 'read.mjs'))
  await writeFile(entry, `
    import assert from 'node:assert/strict'
    import { spawn } from 'node:child_process'
    import { serveSession } from '${import.meta.resolve('@vostride/session/channel')}'
    import { job, tool } from '${import.meta.resolve('@vostride/protocol/session')}'
    import { handle, talk } from '${import.meta.resolve('@vostride/protocol/talk')}'
    const run = fn => serveSession((request, { tools, signal }) => {
      const call = (name, id, input, stop = signal) => tools.find(t => t.name === name).call(input, { id, signal: stop })
      return fn(request, call, tools, signal)
    })
    ${body}
  `)
  const keep = opened.move()
  return { entry, [Symbol.asyncDispose]: () => keep.disposeAsync() }
}

describe.concurrent('a private session process', () => {
  test('corrects a rejected quote, then waits for an independent challenge in the same expect call', async () => {
    await using author = await script(`
      await run(async (request, call) => {
        assert.deepEqual(request.brief.related, ['private'])
        const entry = ${JSON.stringify(promise)}
        const draft = { ...entry, sources: [{ from: 'request', words: 'Every note' }] }
        const submit = (id, entry) => call('promises', id, { entries: [entry], exclusions: [] })
        assert.deepEqual(await submit('quote', draft), { refused: 'Quote the whole sentence.' })
        assert.deepEqual(await submit('corrected', entry), { text: 'Saved' })
        const recording = { ...${JSON.stringify(recording)}, ifBroken: 'A note is missing' }
        const result = await call('expect', 'check', { recording })
        assert.deepEqual(result, { text: 'Confirmed' })
        return { accepted: ['corrected', 'check'], rounds: 3, usage: { output_tokens: 24 } }
      })
    `)
    await using reader = await script(`
      await run(async (request, call) => {
        assert.deepEqual(request, ${JSON.stringify(challenge)})
        assert.equal(process.env.VITEST, undefined)
        assert.equal(process.env.PWD, undefined)
        const page = await call('look', 'check', { as: 'visitor', picture: true })
        assert.deepEqual(page.pictures, [${JSON.stringify(picture)}])
        const proof = { readings: [page.text] }
        const reply = await call('validate', 'proof', { word: 'real', old: false, because: 'Only Ink appeared', proof })
        assert.deepEqual(reply, { text: 'Saved' })
        return { accepted: ['check', 'proof'] }
      })
    `)
    const calls: string[] = []
    const result = await startSession({
      job: discovery, entry: author.entry, signal,
      async handleTool(call) {
        calls.push(call.id)
        if (call.name === 'promises') return call.input.entries[0]?.sources[0]?.words === words.request
          ? { text: 'Saved' } : { refused: 'Quote the whole sentence.' }
        if (call.name !== 'expect') throw new Error('Expected a recording')
        expect(call.input.recording).toMatchObject(recording)
        const check = await startSession({
          job: challenge, entry: reader.entry, signal: call.signal,
          async handleTool(call) {
            calls.push(call.id)
            if (call.name === 'look') return { text: 'r1', pictures: [picture] }
            expect(call.input).toMatchObject({ word: 'real', proof: { readings: ['r1'] } })
            return { text: 'Saved' }
          },
        })
        expect(check.accepted).toEqual(['check', 'proof'])
        return { text: 'Confirmed' }
      },
    })
    expect(result).toEqual({ accepted: ['corrected', 'check'], rounds: 3, usage: { output_tokens: 24 } })
    expect(calls).toEqual(['quote', 'corrected', 'check', 'check', 'proof'])
  })

  test('orders concurrent actions and never repeats an ID during or after a call', async () => {
    await using child = await script(`
      await run(async (_, call) => {
        const click = id => call('act', id, { steps: [{ as: 'visitor', do: 'click', role: 'button', name: 'Save' }] })
        const [first, duplicate, next] = await Promise.all([click('one'), click('one'), click('two')])
        assert.deepEqual([first.text, next.text], ['one', 'two'])
        assert.ok(duplicate.refused)
        assert.ok((await click('one')).refused)
        return { accepted: ['one', 'two'] }
      })
    `)
    const order: string[] = []
    await startSession({
      job: discovery, entry: child.entry, signal,
      async handleTool({ id }) {
        order.push('start ' + id)
        await setTimeout(20)
        order.push('end ' + id)
        return { text: id }
      },
    })
    expect(order).toEqual(['start one', 'end one', 'start two', 'end two'])
  })

  test('plays cases side by side, and a visit waits for them as they wait for it', async () => {
    await using child = await script(`
      await run(async (_, call) => {
        const recording = { ...${JSON.stringify(recording)}, ifBroken: 'A note is missing' }
        const expect = id => call('expect', id, { recording })
        const visit = id => call('begin', id, { build: 'after' })
        await Promise.all([visit('before'), expect('one'), expect('two'), visit('after'), expect('three')])
        return { accepted: ['before', 'one', 'two', 'after', 'three'] }
      })
    `)
    const order: string[] = []
    const both = Promise.withResolvers<void>()
    await startSession({
      job: discovery, entry: child.entry, signal,
      async handleTool({ id }) {
        order.push(id)
        // The first case ends only if the second one has begun as well.
        if (id === 'two') both.resolve()
        if (id === 'one') await both.promise
        await setTimeout(20)
        order.push(id + ' ends')
        return { text: id }
      },
    })
    expect(order.slice(0, 4)).toEqual(['before', 'before ends', 'one', 'two'])
    expect(order.slice(4, 6).toSorted()).toEqual(['one ends', 'two ends'])
    expect(order.slice(6)).toEqual(['after', 'after ends', 'three', 'three ends'])
  })

  test('refuses an unauthorized tool even if a child bypasses its list', async () => {
    await using child = await script(`
      const runner = talk({ input: process.stdin, output: process.stdout, handlers: [
        handle(job, async () => {
          const answer = await runner.call(tool, { name: 'begin', input: { build: 'after' }, id: 'visit' })
          assert.ok(answer.refused)
          return { accepted: [] }
        }),
      ] })
      await runner.closed
    `)
    const handleTool = vi.fn()
    await startSession({ job: { ...words, mode: 'coverage', attempts: [] }, entry: child.entry, signal, handleTool })
    expect(handleTool).not.toHaveBeenCalled()
  })

  test('a replacement reader can answer only the question about lost coverage', async () => {
    await using child = await script(`
      await run(async (request, call, tools) => {
        if (request.mode === 'replacement') assert.deepEqual(tools, [])
        return { accepted: [], answer: { answer: 'whole', why: 'Both notes are checked.' } }
      })
    `)
    const job: Job = { mode: 'replacement', seconds: 10, people: words.people, expectation: promise, original: recording, replacement: recording }
    const result = await startSession({ job, entry: child.entry, signal })
    expect(result).toMatchObject({ answer: { answer: 'whole' } })
    await expect(startSession({ job: discovery, entry: child.entry, signal })).rejects.toThrow('Unexpected answer')
  })

  test('a cancelled call waiting for the visit never acts, even if delivered again', async () => {
    await using child = await script(`
      import { writeFile } from 'node:fs/promises'
      await run(async (_, call) => {
        const stop = new AbortController()
        const first = call('begin', 'first', { build: 'after' })
        const action = { steps: [{ as: 'visitor', do: 'reload' }] }
        const cancelled = call('act', 'cancelled', action, stop.signal)
        stop.abort()
        await assert.rejects(cancelled, { code: ${codes.cancelled} })
        // Duplicates skip the queue. This reply proves the runner read the cancellation ahead of it.
        assert.ok((await call('act', 'cancelled', action)).refused)
        await writeFile(new URL('cancelled', import.meta.url), '')
        await first
        await call('end', 'last', { attempt: 'a' })
        assert.ok((await call('act', 'cancelled', action)).refused)
        return { accepted: ['first', 'last'] }
      })
    `)
    const cancelled = new URL('cancelled', child.entry)
    const calls: string[] = []
    await startSession({
      job: discovery, entry: child.entry, signal,
      async handleTool({ id, signal }) {
        calls.push(id)
        while (id === 'first' && !existsSync(cancelled)) await setTimeout(10, undefined, { signal })
        return { text: 'Done' }
      },
    })
    expect(calls).toEqual(['first', 'last'])
  })

  test('stopping a run cancels the work of a nested session and rejects both late answers', async () => {
    await using child = await script(`
      await run(async (_, call) => {
        await call('diff', 'change', {})
        return { accepted: ['change'] }
      })
    `)
    const stop = new AbortController()
    const reason = new Error('Stopped reading')
    const work: AbortSignal[] = []
    let saved = false
    const session = startSession({
      job: discovery, entry: child.entry, signal: stop.signal,
      async handleTool({ signal }) {
        work.push(signal)
        const next = startSession({
          job: challenge, entry: child.entry, signal,
          async handleTool({ signal }) {
            work.push(signal)
            stop.abort(reason)
            return { text: 'Too late' }
          },
        })
        await expect(next).rejects.toBe(reason)
        // The caller has gone, but the runner is still saving the result of the case.
        await setTimeout(4000)
        saved = true
        return { text: 'Too late' }
      },
    })
    await expect(session).rejects.toBe(reason)
    expect(work.map(s => s.aborted)).toEqual([true, true])
    expect(saved).toBe(true)
  })

  test('the deadline includes loading the child', async () => {
    await using child = await script(`
      await new Promise(resolve => setTimeout(resolve, 150))
      await run(async () => ({ accepted: [] }))
    `)
    const session = startSession({ job: { ...discovery, seconds: 0.02 }, entry: child.entry, signal })
    await expect(session).rejects.toMatchObject({ name: 'TimeoutError' })
  })

  test.each([
    ['23', 'process.exit(23)'],
    ['SIGTERM', "process.kill(process.pid, 'SIGTERM')"],
  ])('reports %s when the child exits without answering', async (status, exit) => {
    await using child = await script(`await run(async () => { ${exit} })`)
    const session = startSession({ job: discovery, entry: child.entry, signal })
    await expect(session).rejects.toMatchObject({ code: codes.closed, message: `Session ended with ${status}` })
  })

  test('stopping a child that closed its pipe does not hide the lost reply', async () => {
    await using child = await script(`
      process.stdout.end()
      setInterval(() => {}, 1000)
    `)
    const session = startSession({ job: discovery, entry: child.entry, signal })
    await expect(session).rejects.toMatchObject({ code: codes.closed, message: 'job: The other side has ended' })
  })

  test('child death stops the pending tool even when its model keeps stdout open', async () => {
    await using child = await script(`
      await run(async (_, call) => {
        const model = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', process.stdout, 'ignore'] })
        await call('diff', String(model.pid), {})
        await call('files', String(process.pid), { build: 'after' })
      })
    `)
    let model = 0
    let stopped = false
    const session = startSession({
      job: { ...discovery, seconds: 3 }, entry: child.entry, signal,
      async handleTool({ name, signal, id }) {
        if (name === 'diff') {
          model = Number(id)
          return { text: 'Ready' }
        }
        process.kill(Number(id), 'SIGKILL')
        try {
          return await setTimeout(10_000, { text: 'Too late' }, { signal })
        } finally {
          stopped = signal.aborted
        }
      },
    })
    await expect(session).rejects.toMatchObject({ code: codes.closed, message: 'Session ended with SIGKILL' })
    expect(stopped).toBe(true)
    expect(model).toBeGreaterThan(0)
    expect(() => process.kill(model, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
  })

  test('a failed handler ends the job with its original error, even when the reader would go on', async () => {
    await using child = await script(`
      await run(async (_, call) => {
        try { await call('diff', 'one', {}) } catch {}
        return { accepted: [] }
      })
    `)
    const failure = new Error('Could not read the change')
    const handleTool = async (): Promise<ToolResult> => { throw failure }
    await expect(startSession({ job: discovery, entry: child.entry, signal, handleTool })).rejects.toBe(failure)
  })

  test('a lost answer or a refusal cannot be reported as an accepted call', async () => {
    await using child = await script(`
      await run(async (_, call) => {
        const reply = await call('diff', 'one', {})
        return { accepted: reply.refused ? ['one'] : [] }
      })
    `)
    const run = (answer: ToolResult) => startSession({ job: discovery, entry: child.entry, signal, handleTool: async () => answer })
    await expect(run({ refused: 'Choose a file' })).rejects.toThrow('did not accept')
    await expect(run({ text: 'Read' })).rejects.toThrow('missed a tool answer')
    await expect(run({ text: 'Read', pictures: [{ ...picture, data: '/tmp/page.png' }] })).rejects.toThrow('Invalid answer')
  })

  test('a model limit still returns which calls reached the runner', async () => {
    await using child = await script(`
      await run(async (_, call) => {
        await call('diff', 'one', {})
        return { accepted: ['one'], reason: 'limit', detail: 'Usage limit reached.' }
      })
    `)
    const session = startSession({ job: discovery, entry: child.entry, signal, handleTool: async () => ({ text: 'Read' }) })
    await expect(session).resolves.toEqual({ accepted: ['one'], reason: 'limit', detail: 'Usage limit reached.' })
  })
})
