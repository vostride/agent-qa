// This program runs inside the closed container. The test supplies the answer function.
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import type { OutgoingHttpHeaders } from 'node:http'
import { createServer } from 'node:https'
import { createInterface } from 'node:readline'
import { text } from 'node:stream/consumers'

export type Received = {
  method: string, path: string, authorized: boolean, id?: number | string,
  params: { arguments?: Record<string, unknown>, name?: string, cursor?: string, uri?: string, _meta?: Record<string, unknown> },
}
type Answer = {
  status?: number, headers?: OutgoingHttpHeaders, raw?: string, result?: object, error?: { code: number, message: string },
  method?: string, params?: object,
} | 'wait' | 'disconnect'
export type Handler = (message: Received, previous: Received[]) => Answer

export async function serve(answer: Handler) {
  const pipe = process.argv[2]
  const previous: Received[] = []
  function receive(body: string, path: string, authorized: boolean, method?: string) {
    const request: Received = { method, params: {}, ...JSON.parse(body || '{}'), path, authorized }
    appendFileSync('requests', JSON.stringify(request) + '\n')
    const reply = answer(request, previous)
    previous.push(request)
    if (typeof reply === 'string') return reply
    const { raw, status = 200, headers, ...data } = reply
    if (request.params._meta && data.result) data.result = { resultType: 'complete', ...data.result }
    return { status, headers, body: raw ?? JSON.stringify({ jsonrpc: '2.0', id: request.id, ...data }) }
  }
  if (pipe) {
    for await (const line of createInterface({ input: process.stdin })) {
      const reply = receive(line, pipe, false)
      if (reply === 'disconnect') {
        process.stdin.destroy()
        break
      }
      if (reply !== 'wait') process.stdout.write(reply.body + '\n')
    }
    return
  }

  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', 'server.key', '-out', 'server.pem',
    '-subj', '/CN=library', '-addext', 'subjectAltName=IP:127.0.0.1',
  ], { stdio: 'ignore' })
  const server = createServer({ key: readFileSync('server.key'), cert: readFileSync('server.pem') }, async (req, res) => {
    const reply = receive(await text(req), req.url!, req.headers.authorization === 'Bearer summer-book', req.method)
    if (reply === 'disconnect') return res.destroy()
    if (reply === 'wait') return
    res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers })
    res.end(reply.body)
  })
  server.listen('/tmp/library.sock', () => writeFileSync('requests', ''))
}
