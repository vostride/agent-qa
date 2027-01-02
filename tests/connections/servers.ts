import { once } from 'node:events'
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import { docker, remove, spawnDocker, withoutProxies } from '../../packages/runner/src/rooms/docker.ts'
import type { Handler, Received } from './peer.ts'

const relay = `
  const connection = require('node:net').connect('/tmp/library.sock')
  process.stdin.pipe(connection).pipe(process.stdout)
  connection.on('close', () => process.exit())
`

// The handler travels as source. Keep it self-contained. The host only forwards TLS bytes.
export async function server(handler: Handler) {
  await using opened = new AsyncDisposableStack()
  const id = 'library-' + crypto.randomUUID()
  const run = (...args: string[]) => docker(['exec', id, ...args])
  await docker([
    'run', '--detach', '--name', id, '--network', 'none', '--log-driver', 'none', '--init', '--user', 'node',
    '--workdir', '/tmp', '--env', 'HOME=/tmp', ...withoutProxies, 'node:26', 'sleep', '600',
  ])
  opened.defer(() => remove(id))
  const source = await readFile(join(import.meta.dirname, 'peer.ts'), 'utf8')
  const input = Readable.from([source, '\nawait serve(', handler.toString(), ')\n'])
  await docker(['exec', '--interactive', id, 'sh', '-c', 'cat > peer.ts'], { input })
  await docker(['exec', '--detach', id, 'sh', '-c', 'node peer.ts >out 2>&1; touch stopped'])
  await run('sh', '-c', 'until test -f requests; do if test -f stopped; then cat out >&2; exit 1; fi; sleep 0.05; done')
  const folder = opened.use(await mkdtempDisposable(join(tmpdir(), 'library-')))
  const certificate = join(folder.path, 'server.pem')
  const pem = await run('cat', 'server.pem')
  await writeFile(certificate, pem + '\n')
  const sockets = new Set<Socket>()
  const proxy = opened.use(createServer(socket => {
    sockets.add(socket)
    const child = spawnDocker(['exec', '--interactive', id, 'node', '--eval', relay], undefined, true)
    child.stdin.on('error', () => socket.destroy())
    child.on('close', () => socket.destroy())
    socket.on('error', () => socket.destroy())
    socket.on('close', () => {
      sockets.delete(socket)
      child.stdin.end()
    })
    socket.pipe(child.stdin)
    child.stdout.pipe(socket)
  }))
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  opened.defer(() => { for (const socket of sockets) socket.destroy() })
  const address = proxy.address()
  if (!address || typeof address === 'string') throw new Error('The test listener did not get a port.')
  const endpoint = `https://127.0.0.1:${address.port}/library`
  const resources = opened.move()
  return {
    endpoint, key: 'summer-book', certificate,
    trust() {
      const original = getCACertificates()
      setDefaultCACertificates([...original, pem])
      return { [Symbol.dispose]: () => setDefaultCACertificates(original) }
    },
    async requests(): Promise<Received[]> {
      const log = await run('cat', 'requests')
      return log ? log.split('\n').map(line => JSON.parse(line)) : []
    },
    // A new synthetic pair of pipes on each launch, independent of the product's container launcher.
    pipe(path: string) {
      const child = spawnDocker(['exec', '--interactive', id, 'node', 'peer.ts', path], undefined, true)
      const closed = once(child, 'close')
      return {
        input: child.stdin, output: child.stdout, problem: () => undefined,
        async [Symbol.asyncDispose]() {
          child.stdin.end()
          await closed
        },
      }
    },
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  }
}
