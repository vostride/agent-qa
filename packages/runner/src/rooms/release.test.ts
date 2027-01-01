import { once } from 'node:events'
import * as stream from 'node:stream'
import { setTimeout } from 'node:timers/promises'
import { expect, test } from 'vitest'
import { multiplex, tunnel } from './multiplex.ts'

const { signal } = new AbortController()

test('only a complete frame with two live connections can release request ends', async () => {
  const input = new stream.PassThrough()
  const output = new stream.PassThrough()
  let replies = ''
  output.on('data', bytes => { replies += bytes })
  const connections: stream.Duplex[] = []
  const writes: number[][] = []
  const relay = multiplex({
    stream, input, output,
    accept(connection, opened) {
      connections.push(connection)
      opened()
    },
    async release(pair) {
      for (const { connection, byte } of pair) writes.push([connections.indexOf(connection), byte])
      return true
    },
  })
  input.write('1 open 0\n2 open 0\n')
  input.write('1 release 5\n5 1 7' + '1 release 5\n5 3 7' + '1 release 7\n256 2 7')
  for (const byte of Buffer.from('2 release 7\n0 1 25')) {
    input.write(Buffer.of(byte))
    expect(writes).toEqual([])
  }
  input.write('5' + '1 data 4\nnext')
  expect(writes).toEqual([[1, 0], [0, 255]])
  expect(String(connections[0]!.read())).toBe('next')
  await expect.poll(() => replies).toContain('2 released 0\n')
  expect(replies.match(/missed/g)).toHaveLength(3)
  input.end('1 release 5\n5 2 ')
  await once(input, 'end')
  expect(writes).toHaveLength(2)
  relay.close()
})

function pipes(options: Pick<Parameters<typeof multiplex>[0], 'flush' | 'release'>) {
  const input = new stream.PassThrough()
  const output = new stream.PassThrough()
  const client = tunnel(input, output)
  const peers: stream.Duplex[] = []
  const relay = multiplex({
    stream, input: output, output: input, ...options,
    accept(connection, opened) {
      peers.push(connection)
      opened()
    },
  })
  const pair = () => [0, 255].map(byte => ({ connection: client.open(), byte }))
  return { client, peers, input, pair, [Symbol.dispose]() { client.close(); relay.close() } }
}

test('waits for both prefixes, then releases in the requested order and waits for confirmation', async () => {
  const flushed = new Map<stream.Duplex, (ok: boolean) => void>()
  const confirm = Promise.withResolvers<boolean>()
  const writes: number[][] = []
  using link = pipes({
    flush(connection, done) { flushed.set(connection, done) },
    release(pair) {
      for (const { connection, byte } of pair) writes.push([link.peers.indexOf(connection), byte])
      return confirm.promise
    },
  })
  const pair = link.pair()
  const [left, right] = link.peers
  const third = link.client.open()
  const body = Buffer.alloc(2 ** 20, 42)
  for (const { connection } of pair) {
    expect(connection.write(body)).toBe(false)
    connection.write('tail')
  }
  let done = false
  async function release() {
    await link.client.release(pair.toReversed(), signal)
    done = true
  }
  const releasing = release()
  const response = once(third, 'data')
  link.peers[2]!.write('still here')
  expect(String(await response)).toBe('still here')
  expect(flushed.size).toBe(0)
  expect(left!.read().equals(body)).toBe(true)
  await expect.poll(() => flushed.has(left!)).toBe(true)
  expect(String(left!.read())).toBe('tail')
  flushed.get(left!)!(true)
  await setTimeout(40)
  expect(writes).toEqual([])
  expect(right!.read().equals(body)).toBe(true)
  await expect.poll(() => flushed.has(right!)).toBe(true)
  expect(String(right!.read())).toBe('tail')
  flushed.get(right!)!(true)
  await expect.poll(() => writes).toEqual([[1, 255], [0, 0]])
  expect(done).toBe(false)
  confirm.resolve(true)
  await releasing
  expect(done).toBe(true)
})

test('a response in the same read as the acknowledgment stays on its side of the release', async () => {
  const input = new stream.PassThrough()
  const output = new stream.PassThrough()
  const client = tunnel(input, output)
  const sent = Promise.withResolvers<void>()
  const seen: string[] = []
  output.on('data', bytes => { if (String(bytes).includes(' release ')) sent.resolve() })
  const pair = [1, 2].map(byte => ({ connection: client.open().on('data', bytes => seen.push(String(bytes))), byte }))
  // A real connection has been read for a while by now.
  await Promise.all(pair.map(({ connection }) => once(connection, 'resume')))
  const release = client.release(pair, signal)
  input.write('1 flushed 0\n2 flushed 0\n')
  await sent.promise
  input.write('2 data 6\nbefore1 released 0\n1 data 5\nafter')
  input.write('2 data 4\nlast')
  await release
  seen.push('ack')
  await expect.poll(() => seen).toEqual(['before', 'ack', 'after', 'last'])
  client.close()
})

test.each(['abort', 'end', 'cut', 'close', 'missed', 'throw'])('an interrupted release rejects once without sending again (%s)', async how => {
  const entered = Promise.withResolvers<void>()
  const confirm = Promise.withResolvers<boolean>()
  let calls = 0
  using link = pipes({
    flush(_, done) { done(true) },
    async release() {
      calls++
      entered.resolve()
      if (how === 'throw') throw Error()
      return await confirm.promise
    },
  })
  const stop = new AbortController()
  const pair = link.pair()
  const missed = expect(link.client.release(pair, stop.signal)).rejects.toThrow()
  await entered.promise
  if (how === 'abort') stop.abort()
  if (how === 'end') link.input.end()
  if (how === 'cut') link.peers[1]!.destroy()
  if (how === 'close') link.client.close()
  if (how === 'missed') confirm.resolve(false)
  await missed
  confirm.resolve(true)
  expect(pair.every(({ connection }) => connection.destroyed)).toBe(true)
  expect(calls).toBe(1)
})

test('can cancel while writing a prefix and still release a new pair', async () => {
  let calls = 0
  using link = pipes({
    flush(_, done) { done(true) },
    async release() { calls++; return true },
  })
  const waiting = link.pair()
  waiting[0]!.connection.write('first')
  const stop = new AbortController()
  const missed = link.client.release(waiting, stop.signal)
  stop.abort()
  await expect(missed).rejects.toThrow()
  expect(calls).toBe(0)
  const next = link.pair()
  await link.client.release(next, signal)
  await link.client.release(next.toReversed(), signal)
  expect(calls).toBe(2)
})
