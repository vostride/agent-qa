import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { explain } from '@vostride/protocol/base'
import { parseData } from '@vostride/protocol/cases'
import { Name, settingsFor } from '@vostride/protocol/extension'
import { regular } from '../store/files.ts'

const builtIn = fileURLToPath(new URL('../../extensions', import.meta.url))

// The files of each extension, `webhooks.ts` or `webhooks/index.ts`. A name with a dot, such as `calls.test.ts`, is none.
// Take the names from the folder, because a Mac would also find Webhooks.ts as webhooks.ts.
async function extensionsIn(folder: string) {
  const found = new Map<string, string[]>()
  if (!existsSync(folder)) return found
  for (const entry of await readdir(folder)) {
    const name = entry.replace(/\.ts$/, '')
    const file = name === entry ? join(name, 'index.ts') : entry
    if (!name.includes('.') && existsSync(join(folder, file))) found.getOrInsertComputed(name, () => []).push(file)
  }
  return found
}

// The file of an extension: the team's own from the saved build, or else the one that comes with vostride.
export async function extensionFile(folder: string, name: string) {
  if (!Name.safeParse(name).success) throw new Error('Use small letters and digits, with single hyphens between them, for the name of an extension.')
  const extensions = join(folder, 'extensions')
  const own = await extensionsIn(extensions)
  const [place, root, files] = own.has(name) ? [extensions, folder, own.get(name)!] : [builtIn, builtIn, (await extensionsIn(builtIn)).get(name)]
  if (!files) {
    const others = own.keys().toArray().toSorted().join(', ')
    throw new Error(`Put ${name}.ts in .vostride/extensions/.${others && ` So far it has only ${others}.`}`)
  }
  if (files.length > 1) throw new Error(`Keep either ${name}.ts or ${name}/index.ts in extensions/.`)
  return { file: join(place, files[0]!), root }
}

export async function settingsOf(folder: string, name: string) {
  const path = join(folder, 'settings.json')
  if (!existsSync(path)) return {}
  try {
    await using file = await regular(path)
    const { data, error } = settingsFor(name).safeParse(parseData(await file.readFile('utf8')))
    if (error) throw new Error(explain(error))
    return data
  } catch (error) {
    throw new Error('Give each extension its settings as text in .vostride/settings.json, such as { "extensions": { "shop": { "currency": "EUR" } } }.\n'
      + (error as Error).message, { cause: error })
  }
}
