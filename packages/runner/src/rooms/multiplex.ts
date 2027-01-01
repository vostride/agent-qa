import { once } from 'node:events'
import * as stream from 'node:stream'
import type { Duplex, Readable, Writable } from 'node:stream'

type Last = { connection: Duplex; byte: number }

type End = {
  stream: Pick<typeof import('node:stream'), 'Duplex'>
  input: Readable
  output: Writable
  accept?: (connection: Duplex, opened: () => void, noRoute: (response: string) => void) => void
  log?: (text: Buffer) => void
  flush?: (connection: Duplex, done: (ok: boolean) => void) => void
  release?: (pair: Last[]) => Promise<boolean>
}

// Carries many connections over one pair of pipes, as lines such as “7 data 512” with that many bytes behind them.
// Both ends run this function. The one in the container gets it as text, on whatever Node the image has, so it uses
// nothing else from this file and nothing that is new
export function multiplex({ stream, input, output, accept, log, flush, release }: End) {
  const max = 8 * 1024 ** 2
  const connections = new Map<string, { connection: Duplex; more: () => void }>()
  const ids = new WeakMap<Duplex, string>()
  let closed = false
  const send = (id: string, what: string, data = Buffer.alloc(0)) => {
    if (closed || !output.writable) return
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
        const data = chunks.length === 1 ? chunks[0]!.chunk : Buffer.concat(chunks.map(({ chunk }) => chunk))
        let offset = 0
        const next = () => {
          const part = data.subarray(offset, offset + connection.writableHighWaterMark)
          offset += part.length
          one.more = offset < data.length ? next : done
          send(id, 'data', part)
        }
        next()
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
    ids.set(connection, id)
    return connection
  }

  // The header names the first connection. Wait for both bytes and the second ID before touching either socket.
  async function together(id: string, data: Buffer) {
    const [, a, other, b] = /^(\d{1,3}) (\d+) (\d{1,3})$/.exec(data.toString('latin1')) ?? []
    const first = connections.get(id)
    const second = other && connections.get(other)
    if (!first || !second || first === second || Number(a) > 255 || Number(b) > 255) return false
    return await release!([{ connection: first.connection, byte: Number(a) }, { connection: second.connection, byte: Number(b) }])
  }

  function receive(id: string, what: string, data: Buffer) {
    if (what === 'open' && accept) {
      if (connections.has(id)) return close()
      accept(add(id), () => send(id, 'open'), response => send(id, 'noRoute', Buffer.from(response)))
    }
    if (what === 'log' && log) log(data)
    const one = connections.get(id)
    if (what === 'release' && release) {
      void together(id, data).then(ok => send(id, ok ? 'released' : 'missed'), () => send(id, 'missed'))
    }
    if (what === 'flush' && flush) {
      if (one) flush(one.connection, ok => send(id, ok ? 'flushed' : 'missed'))
      else send(id, 'missed')
    }
    if (!one) return
    if (what === 'flushed' || what === 'missed') one.connection.emit(what)
    if (what === 'released') {
      // Docker can batch the acknowledgment and a reply. Let the caller observe the release first.
      input.pause()
      setImmediate(() => input.resume())
      one.connection.emit('released')
    }
    if (what === 'open') one.connection.emit('connect')
    if (what === 'noRoute') one.connection.emit('noRoute', data.toString())
    if (what === 'data') {
      if (one.connection.readableLength + data.length > max) return one.connection.destroy()
      one.connection.push(data)
    }
    if (what === 'end') one.connection.push(null)
    if (what === 'cut') one.connection.destroy()
    if (what === 'more') {
      const { more } = one
      one.more = () => {}
      more()
      if (!one.connection.writableLength) one.connection.emit('idle')
    }
  }

  let header = ''
  let pending: { id: string; what: string; data: Buffer; used: number } | undefined
  function close() {
    if (closed) return
    closed = true
    pending = undefined
    for (const { connection } of connections.values()) connection.destroy()
    input.destroy()
    output.destroy()
  }
  // At a frame boundary the owner closes the tunnel after reading Docker's reason on stderr.
  function interrupted() {
    if (header || pending) close()
  }
  input.on('end', interrupted).on('close', interrupted)
  input.on('data', (chunk: Buffer) => {
    let at = 0
    while (at < chunk.length && !closed) {
      if (input.isPaused()) {
        input.unshift(chunk.subarray(at))
        return
      }
      if (!pending) {
        const line = chunk.indexOf(10, at)
        const end = line < 0 ? chunk.length : line
        if (header.length + end - at > 1024) return close()
        header += chunk.toString('latin1', at, end)
        if (line < 0) return
        at = line + 1
        // Some images print a line of their own when Node starts.
        const [, id, what, length] = /^(\d+) (\w+) (\d+)$/.exec(header) ?? []
        header = ''
        if (!id || !what) continue
        const bytes = Number(length)
        if (bytes > max) return close()
        if (chunk.length - at >= bytes) {
          receive(id, what, chunk.subarray(at, at + bytes))
          at += bytes
          continue
        }
        pending = { id, what, data: Buffer.allocUnsafe(bytes), used: 0 }
      }
      // Copy each byte once, including when a frame arrives a byte at a time.
      const { id, what, data, used } = pending
      const copied = chunk.copy(data, used, at)
      at += copied
      pending.used += copied
      if (pending.used < data.length) return
      pending = undefined
      receive(id, what, data)
    }
  })

  let last = 0
  return {
    ids,
    send,
    open() {
      const id = String(++last)
      const connection = add(id)
      if (closed) return connection.destroy()
      send(id, 'open')
      return connection
    },
    // Written there before anything that is sent after it arrives
    log(text: string) {
      send('0', 'log', Buffer.from(text))
    },
    close,
  }
}

export function tunnel(input: Readable, output: Writable) {
  const { open, log, close, ids, send } = multiplex({ stream, input, output })
  const busy = new Set<Duplex>()

  async function release(items: readonly Last[], stop: AbortSignal) {
    const pair = items.map(({ connection, byte }) => {
      const id = ids.get(connection)
      if (!id || busy.has(connection) || !Number.isInteger(byte) || byte < 0 || byte > 255) throw Error('Invalid request end')
      return { connection, byte, id }
    })
    const [first, second] = pair
    if (!first || !second || pair.length !== 2 || first.id === second.id) throw Error('Expected two connections')
    const lost = new AbortController()
    const signal = AbortSignal.any([stop, lost.signal])
    const missed = () => lost.abort(Error('Could not release both requests'))
    const available = () => {
      signal.throwIfAborted()
      if (!input.readable || !output.writable || pair.some(({ connection }) => !connection.writable || !connection.readable)) {
        throw Error('The connection ended')
      }
    }
    for (const { connection } of pair) {
      busy.add(connection)
      connection.once('close', missed).once('end', missed).once('finish', missed).once('missed', missed)
    }
    input.once('end', missed).once('close', missed)
    output.once('finish', missed).once('close', missed)
    try {
      available()
      await Promise.all(pair.map(async ({ connection, id }) => {
        // "more" can come before even the first write. Have the app socket acknowledge the whole prefix.
        if (connection.writableLength) await once(connection, 'idle', { signal })
        available()
        const flushed = once(connection, 'flushed', { signal })
        send(id, 'flush')
        await flushed
      }))
      available()
      const released = once(first.connection, 'released', { signal })
      send(first.id, 'release', Buffer.from(`${first.byte} ${second.id} ${second.byte}`))
      await released
      signal.throwIfAborted()
    } catch (error) {
      missed()
      // Either end may already have arrived. Never try these connections again.
      for (const { connection } of pair) connection.destroy()
      throw error
    } finally {
      input.off('end', missed).off('close', missed)
      output.off('finish', missed).off('close', missed)
      for (const { connection } of pair) {
        connection.off('close', missed).off('end', missed).off('finish', missed).off('missed', missed)
        busy.delete(connection)
      }
    }
  }
  return { open, log, close, release }
}
