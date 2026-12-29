import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { setTimeout } from 'node:timers/promises'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { person, start } from './context.ts'

const { signal } = new AbortController()
let browser: Awaited<ReturnType<typeof start>>

beforeAll(async () => {
  browser = await start(signal)
})
afterAll(async () => {
  await browser?.close()
})

async function site(answer: (path: string, response: ServerResponse, request: IncomingMessage) => void) {
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    answer(new URL(request.url!, 'http://' + request.headers.host).pathname, response, request)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No HTTP listener')
  const proxy = 'http://127.0.0.1:' + address.port
  return Object.assign(server, { settings: { address: proxy, proxy, signal } })
}

test('a delayed sign-in finishes before the next visit, which reads the page filled by a script', async () => {
  let logins = 0
  await using app = await site(async (path, response, request) => {
    if (path === '/enter') {
      response.end(`<script>onload = () => setTimeout(() => fetch('/ticket'), 30)</script>`)
    } else if (path === '/ticket') {
      logins++
      await setTimeout(80)
      response.writeHead(200, { 'Set-Cookie': 'reader=here; Path=/; HttpOnly' }).end()
    } else if (path === '/book') {
      await setTimeout(80)
      response.end('Wildflowers')
    } else if (request.headers.cookie) {
      response.end(`<h1>Loading</h1><script>
        fetch('/book').then(r => r.text()).then(title => document.querySelector('h1').textContent = title)
      </script>`)
    } else response.end('<h1>Guest</h1>')
  })
  await using reader = await person(browser, { ...app.settings, signIn: '/enter' })
  expect((await reader.open('/')).lines).toEqual(['Wildflowers'])
  expect(logins).toBe(1)
})
