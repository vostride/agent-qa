import { once } from 'node:events'
import * as stream from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { expect, test } from 'vitest'
import { multiplex } from './multiplex.ts'

test('what an image prints when Node starts holds up no connection', async () => {
  const input = new stream.PassThrough()
  const connection = multiplex({ stream, input, output: new stream.PassThrough() }).open()
  const connected = once(connection, 'connect')
  input.write('Now using Node 24\n\n1 data -9\n1 open 0\n1 data 5\nhello')
  await connected
  expect(String(connection.read())).toBe('hello')
})

test('a header or body split at any byte still carries binary data and the following frame', () => {
  const input = new stream.PassThrough()
  const tunnel = multiplex({ stream, input, output: new stream.PassThrough() })
  const first = tunnel.open()
  const next = tunnel.open()
  const data = Buffer.from('🌒\n\0')
  const bytes = Buffer.concat([Buffer.from('1 data 6\n'), data, Buffer.from('2 data 3\ntwo')])
  for (const byte of bytes) input.write(Buffer.of(byte))
  expect(first.read()).toEqual(data)
  expect(String(next.read())).toBe('two')
  tunnel.close()
})

test.each(['1 data 8388609\n', '1 data 999999999999999999999999\n', '1'.repeat(2048)])(
  'an oversized header or frame closes its connections before the body arrives (%#)', header => {
    const input = new stream.PassThrough()
    const tunnel = multiplex({ stream, input, output: new stream.PassThrough() })
    const connection = tunnel.open()
    for (const byte of Buffer.from(header)) {
      if (input.destroyed) break
      input.write(Buffer.of(byte))
    }
    expect(connection.destroyed).toBe(true)
    expect(input.destroyed).toBe(true)
    expect(tunnel.open().destroyed).toBe(true)
  })

test('at a clean end the proxy can still read why Docker stopped before it closes the connections', async () => {
  const input = new stream.PassThrough()
  const tunnel = multiplex({ stream, input, output: new stream.PassThrough() })
  const connection = tunnel.open()
  input.end()
  await once(input, 'close')
  expect(connection.destroyed).toBe(false)
  tunnel.close()
  expect(connection.destroyed).toBe(true)
})

test.each(['1 data ', '1 data 4\ncut'])('a pipe ending halfway through %s releases every connection without delivering a partial frame', async tail => {
  const input = new stream.PassThrough()
  const tunnel = multiplex({ stream, input, output: new stream.PassThrough() })
  const a = tunnel.open()
  const b = tunnel.open()
  input.end(tail)
  await once(input, 'close')
  expect(a.destroyed && b.destroyed).toBe(true)
  expect(a.read()).toBeNull()
})

test('one large write travels in bounded frames and ends after the last one', async () => {
  const input = new stream.PassThrough()
  const output = new stream.PassThrough()
  const received = Promise.withResolvers<Buffer>()
  let largest = 0
  output.on('data', (chunk: Buffer) => { largest = Math.max(largest, chunk.length) })
  const sender = multiplex({ stream, input, output })
  const receiver = multiplex({ stream, input: output, output: input, accept(connection, opened) {
    received.resolve(buffer(connection))
    opened()
  } })
  const bytes = Buffer.alloc(9 * 1024 ** 2, 'fruit')
  const sent = sender.open()
  sent.end(bytes)
  expect((await received.promise).equals(bytes)).toBe(true)
  expect(largest).toBeLessThanOrEqual(8 * 1024 ** 2)
  sender.close()
  receiver.close()
})
