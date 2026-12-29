import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { text } from 'node:stream/consumers'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { job, tool, type Job } from '@vostride/protocol/session'
import { codes, handle, Message, talk } from '@vostride/protocol/talk'
import { expect, test } from 'vitest'
import { sessionTools } from './channel.ts'
import { serveTools } from './model/tools.ts'

const signal = new AbortController().signal
const sources = ['diff', 'files', 'source']
const visits = ['act', 'begin', 'end', 'look', 'read']

test('the private server can list and use exactly the tools of each reader', async () => {
  const requests = new PassThrough()
  const replies = new PassThrough()
  const child = talk({ input: replies, output: requests })
  const calls: string[] = []
  const runner = talk({
    input: requests, output: replies,
    handlers: [handle(tool, ({ id }) => {
      calls.push(id)
      return { text: 'Received' }
    })],
  })
  const roles = {
    discover: [...visits, ...sources, 'cannot', 'expect', 'promises'],
    challenge: [...visits, ...sources, 'validate'],
    coverage: [...sources, 'review'],
    replacement: [],
  } satisfies Record<Job['mode'], string[]>
  try {
    for (const mode of Object.keys(roles) as Job['mode'][]) {
      const tools = sessionTools(mode, child, signal)
      expect(tools.map(t => t.name).toSorted()).toEqual(roles[mode].toSorted())
      if (!tools.length) continue
      await using server = await serveTools(tools, { seconds: 10, signal })
      const { url, headers } = JSON.parse(await readFile(join(server.folder, 'mcp.json'), 'utf8')).mcpServers.vostride
      await using opened = new AsyncDisposableStack()
      const client = opened.adopt(new Client({ name: 'notes', version: '1' }, { versionNegotiation: { mode: 'auto' } }), c => c.close())
      await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }))
      const listed = await client.listTools()
      expect(listed.tools.map(t => t.name).toSorted()).toEqual(roles[mode].toSorted())
      for (const item of listed.tools) {
        expect(item.inputSchema).toMatchObject({ type: 'object', additionalProperties: false })
        expect(item.description).toBeTruthy()
      }
      const answer = await client.callTool({ name: 'diff', arguments: {}, _meta: { 'claudecode/toolUseId': mode } })
      expect(answer.content).toEqual([{ type: 'text', text: 'Received' }])
      expect(server.lost).toEqual([])
    }
    expect(calls).toEqual(['discover', 'challenge', 'coverage'])
  } finally {
    await Promise.all([child.close(), runner.close()])
  }
})

test('stdout contains only frames, and neither a second job nor a late call can use the channel', async () => {
  const script = `
    import { serveSession } from '${import.meta.resolve('./channel.ts')}'
    let late
    await serveSession(async (request, { tools, signal }) => {
      const diff = tools.find(t => t.name === 'diff')
      const result = await diff.call({}, { id: 'one', signal })
      late = () => diff.call({}, { id: 'two', signal })
      return { accepted: ['one'], version: result.text }
    })
    await late().then(() => { process.exitCode = 1 }, error => {
      if (error.code !== ${codes.cancelled}) process.exitCode = 2
    })
  `
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script])
  const closed = once(child, 'close')
  const stdout = text(child.stdout.pipe(new PassThrough()))
  const stderr = text(child.stderr)
  const peer = talk({
    input: child.stdout.pipe(new PassThrough()), output: child.stdin,
    handlers: [handle(tool, () => ({ text: '1.2.3' }))],
  })
  const request: Job = {
    mode: 'coverage', seconds: 10, people: ['visitor'], messages: [{ from: 'message', words: '' }], diff: '', readme: [], attempts: [],
  }
  try {
    await expect(peer.call(job, request)).resolves.toEqual({ accepted: ['one'], version: '1.2.3' })
    await expect(peer.call(job, request)).rejects.toMatchObject({ code: codes.failed })
  } finally {
    await peer.close()
  }
  expect(await closed).toEqual([0, null])
  expect(await stderr).toBe('')
  const output = await stdout
  expect(output.endsWith('\n')).toBe(true)
  expect(output.slice(0, -1).split('\n').map(line => Message.parse(JSON.parse(line)))).toMatchObject([
    { method: 'ready' }, { method: 'tool', params: { id: 'one', name: 'diff' } },
    { id: '1', result: { accepted: ['one'] } }, { id: '2', error: { code: codes.failed } },
  ])
})
