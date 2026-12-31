import type { Duplex, Readable, Writable } from 'node:stream'

type End = {
  stream: Pick<typeof import('node:stream'), 'Duplex'>
  input: Readable
  output: Writable
  accept?: (connection: Duplex, opened: () => void, noRoute: (response: string) => void) => void
  log?: (text: Buffer) => void
}

// Carries many connections over one pair of pipes, as lines such as “7 data 512” with that many bytes behind them.
// Both ends run this function. The one in the container gets it as text, on whatever Node the image has, so it uses
// nothing else from this file and nothing that is new
export function multiplex({ stream, input, output, accept, log }: End) {
  const connections = new Map<string, { connection: Duplex; more: () => void }>()
  const send = (id: string, what: string, data = Buffer.alloc(0)) => {
    output.write(`${id} ${what} ${data.length}\n`)
    if (data.length) output.write(data)
  }

  function add(id: string) {
    const connection = new stream.Duplex({
      // Docker holds back the end of what goes in for about 15 ms, so little at a time would be slow
      highWaterMark: 2 ** 20,
      // Only then does the other end send on, so whoever reads slowly holds up nobody else
      read: () => send(id, 'more'),
      writev(chunks, done) {
        one.more = done
        send(id, 'data', Buffer.concat(chunks.map(({ chunk }) => chunk)))
      },
      final(done) {
        send(id, 'end')
        done()
      },
      destroy(error, done) {
        connections.delete(id)
        // After a proper end it would take away what the other end has not read yet
        if (!connection.readableEnded || !connection.writableFinished) send(id, 'cut')
        done(error)
      },
    })
    const one = { connection, more: () => {} }
    connections.set(id, one)
    return connection
  }

  let rest = Buffer.alloc(0)
  input.on('data', (chunk: Buffer) => {
    rest = Buffer.concat([rest, chunk])
    for (;;) {
      const line = rest.indexOf('\n')
      if (line < 0) return
      // Some images print a line of their own when Node starts
      const [, id = '', what, length = 0] = /^(\d+) (\w+) (\d+)$/.exec(rest.toString('latin1', 0, line)) ?? []
      const end = line + 1 + Number(length)
      if (rest.length < end) return
      const data = rest.subarray(line + 1, end)
      rest = rest.subarray(end)

      if (what === 'open' && accept) accept(add(id), () => send(id, 'open'), response => send(id, 'noRoute', Buffer.from(response)))
      if (what === 'log' && log) log(data)
      const one = connections.get(id)
      if (!one) continue
      if (what === 'open') one.connection.emit('connect')
      if (what === 'noRoute') one.connection.emit('noRoute', data.toString())
      if (what === 'data') one.connection.push(data)
      if (what === 'end') one.connection.push(null)
      if (what === 'cut') one.connection.destroy()
      if (what === 'more') {
        const { more } = one
        one.more = () => {}
        more()
      }
    }
  })

  let last = 0
  return {
    open() {
      const id = String(++last)
      send(id, 'open')
      return add(id)
    },
    // Written there before anything that is sent after it arrives
    log(text: string) {
      send('0', 'log', Buffer.from(text))
    },
    close() {
      for (const { connection } of connections.values()) connection.destroy()
    },
  }
}
