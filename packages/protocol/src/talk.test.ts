import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { PassThrough } from 'node:stream'
import { text } from 'node:stream/consumers'
import { setTimeout } from 'node:timers/promises'
import { describe, expect, test, vi } from 'vitest'
import { z } from 'zod'
import { codes, handle, Message, talk, type Handler } from './talk.ts'

const nothing = z.strictObject({})
const add = { method: 'add', params: z.strictObject({ a: z.int(), b: z.int() }), result: z.int() }
const count = { method: 'count', params: nothing, result: z.int() }
const double = { method: 'double', params: z.strictObject({ n: z.int() }), result: z.int() }
const echo = { method: 'echo', params: z.strictObject({ text: z.string() }), result: z.string() }
const wait = { method: 'wait', params: nothing, result: nothing }
const work = { method: 'work', params: nothing, result: z.array(z.int()) }

const untilStopped = (signal: AbortSignal) => setTimeout(60_000, {}, { signal })
const messages = (sent: string) => sent.split('\n').slice(0, -1).map((line) => Message.parse(JSON.parse(line)))
const answersTo = (sent: string, id: string) => messages(sent).filter((one) => !('method' in one) && one.id === id)

function start(code: string, handlers: Handler[] = []) {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import { setTimeout } from 'node:timers/promises'
    import { z } from 'zod'
    import { handle, talk } from '${import.meta.resolve('./talk.ts')}'
    const pipes = { input: process.stdin, output: process.stdout }
    const method = (name, params = {}) => ({ method: name, params: z.strictObject(params), result: z.unknown() })
    ${code}`], { cwd: import.meta.dirname, stdio: 'pipe' })
  const output = text(child.stdout.pipe(new PassThrough()))
  const peer = talk({ input: child.stdout.pipe(new PassThrough()), output: child.stdin, handlers })
  const end = async () => {
    const [sent, problems, [exitCode, signal]] = await Promise.all([output, text(child.stderr), once(child, 'close')])
    return { sent, exit: { exitCode, signal, problems } }
  }
  return { child, peer, ended: end() }
}
const clean = { exitCode: 0, signal: null, problems: '' }

describe.concurrent('a runner and its child', () => {
  test('a call made while the child is loading runs once, and one that was cancelled by then never runs', async () => {
    const { peer, ended } = start(`
      await setTimeout(300)
      let count = 0
      talk({ ...pipes, handlers: [
        handle(method('add', { a: z.int(), b: z.int() }), ({ a, b }) => { count++; return a + b }),
        handle(method('count'), () => count),
      ] })`)
    const stop = new AbortController()
    const cancelled = peer.call(add, { a: 1, b: 1 }, stop.signal)
    const kept = peer.call(add, { a: 2, b: 2 })
    stop.abort()
    await expect(cancelled).rejects.toMatchObject({ code: codes.cancelled, message: 'add: Cancelled' })
    expect(await kept).toBe(4)
    expect(await peer.call(count, {})).toBe(1)
    await peer.close()
    const { sent, exit } = await ended
    expect(exit).toEqual(clean)
    expect(['1', '2', '3'].map((id) => answersTo(sent, id).length)).toEqual([0, 1, 1])
  })

  test('both call each other at the same time, also from within a handler', async () => {
    const doubled: number[] = []
    const { peer, ended } = start(`
      const double = method('double', { n: z.int() })
      const peer = talk({ ...pipes, handlers: [
        handle(method('work'), async () => [await own, await peer.call(double, { n: 4 })]),
      ] })
      const own = peer.call(double, { n: 2 })`, [
      handle(double, async ({ n }) => {
        doubled.push(n)
        await setTimeout(100)
        return n * 2
      }),
    ])
    expect(await peer.call(work, {})).toEqual([4, 8])
    expect(doubled).toEqual([2, 4])
    await peer.close()
    const { sent, exit } = await ended
    expect(exit).toEqual(clean)
    expect(answersTo(sent, '1')).toHaveLength(1)
  })

  test('a call cancelled while the pipe is full never runs, and the next one runs once', async () => {
    const { child, peer, ended } = start(`
      let calls = 0
      talk({ ...pipes, handlers: [
        handle(method('count'), () => ++calls),
        handle(method('echo', { text: z.string() }), ({ text }) => text),
      ] })`)
    expect(await peer.call(count, {})).toBe(1)
    const stop = new AbortController()
    const text = 'x'.repeat(child.stdin.writableHighWaterMark)
    child.stdin.cork()
    const first = peer.call(echo, { text })
    const cancelled = peer.call(count, {}, stop.signal)
    const next = peer.call(count, {})
    stop.abort()
    child.stdin.uncork()
    await expect(cancelled).rejects.toMatchObject({ code: codes.cancelled })
    expect(await first).toBe(text)
    const result = await next
    await peer.close()
    const { sent, exit } = await ended
    expect(exit).toEqual(clean)
    expect(result).toBe(2)
    expect(answersTo(sent, '3')).toHaveLength(0)
    expect(answersTo(sent, '4')).toHaveLength(1)
  })

  test('text comes back as it was', async () => {
    const { peer, ended } = start(`talk({ ...pipes, handlers: [handle(method('echo', { text: z.string() }), ({ text }) => text)] })`)
    const strange = 'one\u2028two\u2029three\r\nfour\u0085\u0000 Übergröße 👩‍👩‍👧 \uD800 \\n {"jsonrpc":"2.0"}\n'
    expect(await peer.call(echo, { text: strange })).toBe(strange)
    await peer.close()
    expect((await ended).exit).toEqual(clean)
  })

  test.each(['process.exit()', ''])('a child that closes right after a large answer delivers all of it and ends: %s', async (exit) => {
    const { peer, ended } = start(`
      const { promise: answered, resolve } = Promise.withResolvers()
      const peer = talk({ ...pipes, handlers: [
        handle(method('echo', { text: z.string() }), ({ text }) => { setImmediate(resolve); return text.repeat(1_000_000) }),
      ] })
      await answered
      await peer.close()
      ${exit}`)
    expect(await peer.call(echo, { text: '𝄞é' }) === '𝄞é'.repeat(1_000_000)).toBe(true)
    await peer.closed
    expect((await ended).exit).toEqual(clean)
  })

  test('a cancelled call stops its handler and what that is waiting for, and the others go on', async () => {
    const started = Promise.withResolvers<AbortSignal>()
    const { peer, ended } = start(`
      let count = 0
      const peer = talk({ ...pipes, handlers: [
        handle(method('count'), () => count),
        handle(method('work'), async (_, { signal }) => {
          try { return await peer.call(method('wait'), {}, signal) } catch (error) { if (error.message === 'wait: Cancelled') count++; throw error }
        }),
      ] })`, [
      handle(wait, (_, { signal }) => {
        started.resolve(signal)
        return untilStopped(signal)
      }),
    ])
    const stop = new AbortController()
    const cancelled = peer.call(work, {}, stop.signal)
    const nested = await started.promise
    expect(await peer.call(count, {})).toBe(0)
    stop.abort()
    await expect(cancelled).rejects.toMatchObject({ code: codes.cancelled, message: 'work: Cancelled' })
    if (!nested.aborted) await once(nested, 'abort')
    expect(await peer.call(count, {})).toBe(1)
    await peer.close()
    const { sent, exit } = await ended
    expect(exit).toEqual(clean)
    expect(answersTo(sent, '1')).toEqual([{ jsonrpc: '2.0', id: '1', error: { code: codes.cancelled, message: 'Cancelled' } }])
  })

  test('each mistake gives its caller one error, without a word of the app, and the connection stays', async () => {
    const { peer, ended } = start(`
      talk({ ...pipes, handlers: [
        handle(method('add', { a: z.int(), b: z.int() }), () => { throw new Error('cookie: session=apple-pie') }),
        handle(method('count'), () => 'apple-pie'),
        handle(method('wait'), () => {}),
      ] })`)
    await expect(peer.call(double, { n: 1 })).rejects.toMatchObject({ code: codes.unknownMethod, message: 'double: Method not found' })
    // @ts-expect-error The compiler finds it too
    const wrong = peer.call(add, { a: 'apple-pie', b: 2 })
    await expect(wrong).rejects.toMatchObject({ code: codes.wrongParams, message: expect.stringMatching(/^add: Invalid params\n.*\n.* at a$/) })
    await expect(wrong).rejects.not.toThrow('apple-pie')
    await expect(peer.call(count, {})).rejects.toMatchObject({ code: codes.failed, message: expect.stringMatching(/^count: Invalid result\n(?!.*apple-pie)/) })
    await expect(peer.call(wait, {})).rejects.toMatchObject({ code: codes.failed, message: expect.stringMatching(/^wait: Invalid result\n/) })
    await expect(peer.call(add, { a: 1, b: 2 })).rejects.toMatchObject({ code: codes.failed, message: 'add: Internal error' })
    await peer.close()
    const { sent, exit } = await ended
    expect(exit).toEqual(clean)
    expect(['1', '2', '3', '4', '5'].map((id) => answersTo(sent, id).length)).toEqual([1, 1, 1, 1, 1])
  })

  test('when the child is killed, its calls fail once and what is done for it stops', async () => {
    const started = Promise.withResolvers<void>()
    let stopped = false
    const { child, peer, ended } = start(`
      const peer = talk({ ...pipes, handlers: [handle(method('work'), () => peer.call(method('wait'), {}))] })`, [
      handle(wait, async (_, { signal }) => {
        started.resolve()
        try {
          return await untilStopped(signal)
        } finally {
          await setTimeout(50)
          stopped = true
        }
      }),
    ])
    const lost = peer.call(work, {})
    await started.promise
    child.kill('SIGKILL')
    await expect(lost).rejects.toMatchObject({ code: codes.closed, message: 'work: The other side has ended' })
    await expect(peer.call(work, {})).rejects.toMatchObject({ code: codes.closed })
    await peer.closed
    expect(stopped).toBe(true)
    expect((await ended).exit).toEqual({ exitCode: null, signal: 'SIGKILL', problems: '' })
  })

  test('when the runner closes, the child stops its work and ends by itself', async () => {
    const started = Promise.withResolvers<void>()
    const { peer, ended } = start(`
      const peer = talk({ ...pipes, handlers: [handle(method('work'), async (_, { signal }) => {
        await peer.call(method('wait'), {})
        await setTimeout(60_000, undefined, { signal })
      })] })
      await peer.closed
      process.exitCode = 7`, [
      handle(wait, () => {
        started.resolve()
        return {}
      }),
    ])
    const open = peer.call(work, {})
    await started.promise
    void peer.close()
    await expect(open).rejects.toMatchObject({ code: codes.closed, message: 'work: The connection is closed' })
    await peer.closed
    expect((await ended).exit).toEqual({ ...clean, exitCode: 7 })
  })
})

const ready = { method: 'ready' }
const call = (id: string, n: number) => ({ id, method: 'double', params: { n } })
const line = (message: object) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`

function wire(handlers: Handler[] = [], signal?: AbortSignal) {
  const input = new PassThrough()
  const output = new PassThrough()
  return { input, output, sent: text(output), peer: talk({ input, output, handlers, signal }) }
}

describe('a connection with limits', () => {
  function limited(bytes: number, handlers: Handler[] = []) {
    const input = new PassThrough()
    const output = new PassThrough()
    const peer = talk({ input, output, handlers, limits: { bytes, calls: 2 } })
    return { input, output, peer }
  }

  test('the limit counts UTF-8 bytes per message even with a split character and several messages together', async () => {
    const result = 'café 🎂'.repeat(100)
    const reply = (id: string) => line({ id, result })
    const { input, peer } = limited(Buffer.byteLength(reply('1')) - 1)
    const one = peer.call(echo, { text: 'one' })
    const two = peer.call(echo, { text: 'two' })
    for (const byte of Buffer.from(line(ready) + reply('1'))) input.write(Buffer.of(byte))
    input.end(reply('2') + line(ready))
    expect(await Promise.all([one, two])).toEqual([result, result])
    await peer.closed
  })

  test.each([false, true])('an oversized message stops before the rest of the line arrives, byte by byte = %s', async split => {
    const run = vi.fn(() => 1)
    const { input, peer } = limited(100, [handle(count, run)])
    const open = peer.call(count, {})
    const bytes = Buffer.from('é'.repeat(50))
    if (split) for (const byte of bytes) input.write(Buffer.of(byte))
    else input.write(bytes)
    expect(input.destroyed).toBe(false)
    input.write('x')
    const stopped = input.destroyed
    if (!stopped) input.end('\n' + line({ id: '2', method: 'count', params: {} }))
    await expect(open).rejects.toThrow(/100 bytes/)
    expect(stopped).toBe(true)
    expect(run).not.toHaveBeenCalled()
    await peer.closed
  })

  test('an unfinished answer at EOF never counts', async () => {
    const { input, peer } = limited(100)
    const open = peer.call(count, {})
    input.end(line(ready) + line({ id: '1', result: 7 }).trimEnd())
    await expect(open).rejects.toThrow(/part of a message/)
    await peer.closed
  })

  test('extra calls cannot start more work and unfinished handlers are cancelled', async () => {
    const started: AbortSignal[] = []
    const { input, peer } = limited(1000, [handle(wait, (_, { signal }) => {
      started.push(signal)
      return untilStopped(signal)
    })])
    const open = peer.call(count, {})
    input.end(['1', '2', '3', '4'].map(id => line({ id, method: 'wait', params: {} })).join(''))
    await expect(open).rejects.toThrow(/too many calls/i)
    await peer.closed
    expect(started).toHaveLength(2)
    expect(started.every(signal => signal.aborted)).toBe(true)
  })

  test('unsent calls are bounded and freed on cancellation', async () => {
    const { peer } = limited(200)
    const cancel = new AbortController()
    const one = peer.call(count, {}, cancel.signal)
    const two = peer.call(count, {})
    await expect(peer.call(count, {})).rejects.toThrow(/too many calls/i)
    cancel.abort()
    await expect(one).rejects.toThrow('Cancelled')
    await expect(peer.call(echo, { text: '🍏'.repeat(100) })).rejects.toThrow(/200 bytes/)
    const three = peer.call(count, {})
    await Promise.all([expect(two).rejects.toThrow('closed'), expect(three).rejects.toThrow('closed'), peer.close()])
  })

  test('a caller that stops reading replies cannot fill the output pipe indefinitely', async () => {
    const { input, output, peer } = limited(1024, [handle(count, () => 1)])
    output.cork()
    const open = peer.call(count, {})
    // An unknown method has an immediate answer, so there is only one open call at a time.
    for (let i = 0; i < 100 && !input.destroyed; i++) input.write(line({ id: String(i), method: 'missing' }))
    const queued = output.writableLength
    output.uncork()
    if (!input.destroyed) input.end()
    await expect(open).rejects.toThrow(/not reading/)
    expect(queued).toBeLessThanOrEqual(1024)
    await peer.closed
  })
})

describe('on the wire', () => {
  test('a message counts once its line is complete, wherever the bytes are cut', async () => {
    const texts: string[] = []
    const { input, sent, peer } = wire([handle(echo, ({ text }) => {
      texts.push(text)
      return text
    })])
    for (const byte of Buffer.from(line({ id: '1', method: 'echo', params: { text: 'é\u2028👩‍👧' } }))) input.write(Buffer.of(byte))
    input.write(line({ id: '2', method: 'echo', params: { text: 'two' } }) + line({ id: '3', method: 'echo', params: { text: 'three' } }))
    input.end(line({ id: '4', method: 'echo', params: { text: 'cut off' } }).trimEnd())
    await peer.closed
    expect(texts).toEqual(['é\u2028👩‍👧', 'two', 'three'])
    expect(messages(await sent)[0]).toEqual({ jsonrpc: '2.0', ...ready })
  })

  test('only the first answer counts, and none after the call was cancelled', async () => {
    const { input, sent, peer } = wire()
    const stop = new AbortController()
    const first = peer.call(double, { n: 1 })
    const cancelled = peer.call(double, { n: 2 }, stop.signal)
    input.write(line(ready))
    await setTimeout(10)
    stop.abort()
    input.write([line({ id: '2', result: 4 }), line({ id: '1', result: 2 }), line({ id: '1', result: 3 }), line({ id: '9', result: 0 })].join(''))
    expect(await first).toBe(2)
    await expect(cancelled).rejects.toMatchObject({ code: codes.cancelled })
    await expect(peer.call(double, { n: 3 }, stop.signal)).rejects.toMatchObject({ code: codes.cancelled })
    await peer.close()
    expect(messages(await sent)).toMatchObject([ready, call('1', 1), call('2', 2), { method: 'cancel', params: { id: '2' } }])
  })

  test('an answer that is still on its way counts, also if nothing can be sent any more', async () => {
    const { input, output, sent, peer } = wire()
    input.write(line(ready))
    const last = peer.call(double, { n: 1 })
    output.destroy(new Error('EPIPE'))
    await expect(sent).rejects.toThrow('EPIPE')
    input.end(line({ id: '1', result: 2 }))
    expect(await last).toBe(2)
    await peer.closed
  })

  test.each([
    ['no JSON', 'token=apple-pie\n'],
    ['another version', '{"jsonrpc":"1.0","method":"ready"}\n'],
    ['a field that nobody knows', line({ ...ready, token: 'apple-pie' })],
    ['a notification that nobody knows', line({ method: 'progress', params: { token: 'apple-pie' } })],
    ['an answer and an error in one', line({ id: '1', result: 'apple-pie', error: { code: 1, message: '' } })],
    ['the same call twice', line(call('7', 1)) + line(call('7', 1))],
  ])('%s ends the connection, and nothing after it runs', async (_what, lines) => {
    let runs = 0
    const { input, peer } = wire([handle(double, ({ n }) => {
      runs++
      return n * 2
    })])
    const open = peer.call(double, { n: 1 })
    input.write(lines + line(call('8', 1)))
    await expect(open).rejects.toMatchObject({ code: codes.closed, message: expect.stringMatching(/^double: The other side sent a (line that is no message|call twice)$/) })
    await peer.closed
    expect(runs).toBe(lines.includes('"7"') ? 1 : 0)
  })

  test('the signal of the run cancels everything on both sides', async () => {
    const run = new AbortController()
    const stopped = vi.fn()
    const { input, sent, peer } = wire([handle(wait, async (_, { signal }) => {
      signal.addEventListener('abort', stopped)
      return untilStopped(signal)
    })], run.signal)
    input.write(line(ready) + line({ id: '1', method: 'wait', params: {} }))
    const open = peer.call(double, { n: 1 }, run.signal)
    await setTimeout(10)
    run.abort()
    await expect(open).rejects.toMatchObject({ code: codes.cancelled, message: 'double: Cancelled' })
    await expect(peer.call(double, { n: 2 })).rejects.toMatchObject({ code: codes.cancelled })
    await peer.closed
    expect(stopped).toHaveBeenCalledOnce()
    expect(messages(await sent)).toMatchObject([ready, call('1', 1)])
  })
})
