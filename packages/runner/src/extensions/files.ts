import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Name, Settings } from '@vostride/protocol/extension'
import { regular } from '../store/files.ts'

const builtIn = fileURLToPath(new URL('../../extensions', import.meta.url))

// The file of an extension: the team's own from the saved build, or else the one that comes with vostride.
export function extensionFile(folder: string, name: string) {
  if (!Name.safeParse(name).success) throw new Error('Use small letters and digits, with single hyphens between them, for the name of an extension.')
  for (const extensions of [join(folder, 'extensions'), builtIn]) {
    const [file, other] = [`${name}.ts`, `${name}/index.ts`].map(file => join(extensions, file)).filter(existsSync)
    if (other) throw new Error(`Keep either ${name}.ts or ${name}/index.ts in extensions/.`)
    if (file) return { file, root: extensions === builtIn ? builtIn : folder }
  }
  throw new Error(`Put ${name}.ts in .vostride/extensions/ of the old build.`)
}

export async function settingsOf(folder: string) {
  const path = join(folder, 'settings.json')
  if (!existsSync(path)) return {}
  try {
    await using file = await regular(path)
    return Settings.parse(JSON.parse(await file.readFile('utf8'))).extensions ?? {}
  } catch (error) {
    throw new Error('Give each extension its settings as text in .vostride/settings.json, such as { "extensions": { "shop": { "currency": "EUR" } } }.', { cause: error })
  }
}
