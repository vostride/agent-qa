import { hash } from 'node:crypto'
import { load, type Offers } from '@vostride/protocol/extension'
import { DockerError } from '../rooms/docker.ts'
import { bundle } from './bundle.ts'
import { extensionFile, settingsOf } from './files.ts'
import { startExtension } from './process.ts'
import { openRoom } from './room.ts'

type Setup = { folder: string, name: string, options: string[], image: string, signal: AbortSignal }
type Loaded = { code: string, hash: string, builtIn: boolean, settings: Record<string, string>, offers: Offers, missing: string[] }

// Runs an extension once by itself to learn what it offers. No handler is called, and its container has no app, no variables,
// no key and no network. A mistake comes back with its line, and a setting that nobody has filled in with the place for it.
export async function loadExtension({ folder, name, options, image, signal }: Setup): Promise<Loaded | { problem: string }> {
  try {
    const { file, root } = await extensionFile(folder, name)
    const settings = await settingsOf(folder, name)
    const code = await bundle(file, root)
    await using room = await openRoom({ code, options: [...options, '--network', 'none'], image, signal })
    await using extension = startExtension({ container: room.id, name, signal, environment: {}, failed: '' })
    const offers = await extension.within(10)(load, { settings, standIn: crypto.randomUUID() })
    const missing = Object.entries(offers.settings)
      .filter(([setting]) => !Object.hasOwn(settings, setting))
      .map(([setting, { description, place }]) =>
        `Give “${setting}” a value in .vostride/settings.json, such as { "extensions": { "${name}": { ${JSON.stringify(setting)}: "…" } } }. ${description} (${place})`)
    return { code, hash: hash('sha256', code), builtIn: root !== folder, settings, offers, missing }
  } catch (error) {
    signal.throwIfAborted()
    // It says nothing about the extension.
    if (error instanceof DockerError) throw error
    return { problem: (error as Error).message }
  }
}
