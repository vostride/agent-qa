import { join } from 'node:path'
import { CannotBegin } from '../cannot-begin.ts'
import { findImage } from '../rooms/docker.ts'
import { bundle } from './bundle.ts'
import { extensionFile, settingsOf } from './files.ts'

// What a run can start beside the app. The extensions of the old build count for both builds, so that a change can't bend its own check.
export function openShelf(before: string, say: (line: string) => void = () => {}) {
  const folder = join(before, '.vostride')
  const programs = new Map<string, Promise<string>>()
  const builtIn = new Set<string>()
  const problems = new Map<string, string>()
  let settings: Record<string, Record<string, string>> = {}
  let reading: Promise<typeof settings> | undefined
  let image: Promise<string> | undefined

  async function make(name: string) {
    try {
      const { file, root } = extensionFile(folder, name)
      if (root !== folder) builtIn.add(name)
      settings = await (reading ??= settingsOf(folder))
      return await bundle(file, root)
    } catch (error) {
      const why = `Cannot load the extension “${name}”. ${(error as Error).message}`
      problems.set(name, why)
      throw new CannotBegin(why, { cause: error })
    }
  }
  return {
    program: (name: string) => programs.getOrInsertComputed(name, make),
    builtIn: (name: string) => builtIn.has(name),
    settings: (name: string) => Object.hasOwn(settings, name) ? settings[name]! : {},
    problem: (name: string) => problems.get(name),
    image: (signal: AbortSignal) => image ??= findImage('node:26-slim', signal, say),
  }
}
export type Shelf = ReturnType<typeof openShelf>
