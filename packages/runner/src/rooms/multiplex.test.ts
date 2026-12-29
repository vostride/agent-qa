import { once } from 'node:events'
import * as stream from 'node:stream'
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
