import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { copyAsRoot, docker, remove } from '../rooms/docker.ts'
import { bundle } from './bundle.ts'
import { program } from './process.ts'

export type Program = string

let host: Promise<string> | undefined

// A closed container with the program of one extension, which it cannot change. The options say what it gets besides.
export async function openRoom({ code, options, image, signal }: { code: Program, options: string[], image: string, signal: AbortSignal }) {
  await using files = await mkdtempDisposable(join(tmpdir(), 'vostride-'))
  await writeFile(join(files.path, 'host.mjs'), await (host ??= bundle(fileURLToPath(new URL('./host/main.ts', import.meta.url)))), { mode: 0o644 })
  await writeFile(join(files.path, 'extension.mjs'), code, { mode: 0o644 })
  await using opened = new AsyncDisposableStack()
  const id = `vostride-${crypto.randomUUID()}`
  signal.throwIfAborted()
  opened.defer(() => remove(id))
  // Wait for create even on cancellation, so removal cannot overtake it.
  await docker(['create', '--name', id, ...options, '--entrypoint', '', image, 'sleep', 'infinity'])
  await copyAsRoot(files.path, `${id}:${program}`, signal)
  await docker(['start', id], { signal })
  const resources = opened.move()
  return { id, [Symbol.asyncDispose]: () => resources.disposeAsync() }
}
