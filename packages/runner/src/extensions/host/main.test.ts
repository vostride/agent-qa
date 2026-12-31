import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtempDisposable, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { load, read, step } from '@vostride/protocol/extension'
import { talk } from '@vostride/protocol/talk'
import { bundle } from '../bundle.ts'

// The same program and streams as in a container, without one.
async function begin(name: string, code: string) {
  await using opened = new AsyncDisposableStack()
  const root = opened.use(await mkdtempDisposable(join(await realpath(tmpdir()), 'desk-')))
  const [folder, host, extension] = ['.vostride', 'host.mjs', 'extension.mjs'].map(part => join(root.path, part)) as [string, string, string]
  const file = join(folder, 'extensions', name + '.ts')
  await mkdir(join(folder, 'extensions'), { recursive: true })
  await writeFile(file, code)
  await writeFile(host, await bundle(fileURLToPath(new URL('./main.ts', import.meta.url))))
  await writeFile(extension, await bundle(file, folder))
  const child = spawn(process.execPath, ['--enable-source-maps', host, extension, ''], { stdio: ['pipe', 'ignore', 'inherit', 'pipe'] })
  const closed = once(child, 'close')
  const peer = talk({ input: child.stdio[3] as Readable, output: child.stdin! })
  opened.defer(async () => {
    child.kill()
    await Promise.all([peer.close(), closed])
  })
  await peer.call(load, { settings: {}, standIn: 'stand-in' })
  const resources = opened.move()
  return { call: peer.call, [Symbol.asyncDispose]: () => resources.disposeAsync() }
}

test('a mistake is told in its own words, with a line of the extension and never one of ours', async () => {
  await using desk = await begin('desk', `
    export default api => {
      api.registerStep('close', {
        description: 'Closes a ticket', parameters: { title: 'Its title' },
        execute({ title }) { throw new Error('There is no ticket “' + title + '”') },
      })
      api.registerReading('tickets', { description: 'Every ticket', execute: () => [{ Title: 'Leak', Rooms: ['Attic'] }] })
    }
  `)
  const close = (input: Record<string, string>) => desk.call(step, { name: 'close', input, as: 'visitor' })
  await expect(close({ title: 'Lamp' })).rejects.toThrow(/There is no ticket “Lamp” \(desk\.ts:5\)$/)
  await expect(close({ titel: 'Lamp' })).rejects.toThrow(/“close” takes title\. Look at “titel”$/)
  const answer = (name: string) => desk.call(read, { name, input: {}, as: 'visitor' })
  await expect(answer('ticket')).rejects.toThrow(/It has no reading “ticket”, only tickets$/)
  await expect(answer('tickets')).rejects.toThrow(/“tickets”.*row 1.*“Rooms”/)
})

test('a bad cell is identified before JSON can change it or leave it out', async () => {
  await using desk = await begin('daily', `
    export default api => {
      const wrong = { date: new Date(), list: [], bytes: new Uint8Array(2), number: NaN, infinity: Infinity }
      api.registerReading('items', {
        description: 'Recent items', parameters: { kind: 'Field' },
        execute: ({ kind }) => [{ Name: 'Desk', Price: 2 }, { Name: 'Chair', Price: wrong[kind] }],
      })
    }
  `)
  for (const kind of ['date', 'list', 'bytes', 'number', 'infinity']) {
    await expect(desk.call(read, { name: 'items', input: { kind }, as: 'visitor' }))
      .rejects.toThrow(/“items”.*row 2.*“Price”/)
  }
})
