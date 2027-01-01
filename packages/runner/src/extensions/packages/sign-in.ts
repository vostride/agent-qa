import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { regular } from '../../store/files.ts'

// Only the person's file may refer to their environment, never a project's .npmrc.
export async function signIns(registries: Record<string, string>) {
  const settings = process.env.npm_config_userconfig || process.env.NPM_CONFIG_USERCONFIG || join(homedir(), '.npmrc')
  let text: string
  try {
    await using file = await regular(join(await realpath(dirname(settings)), basename(settings)))
    text = await file.readFile('utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new Error('Use a readable file without links for your npm sign-in.', { cause: error })
  }

  const byPath = new Map<string, Record<string, string>>()
  for (const line of text.split(/\r\n?|\n/)) {
    const match = /^\s*(\/\/[^\s?#]+):(_authToken|_auth|username|_password)\s*=\s*(.+?)\s*$/.exec(line)
    if (!match) continue
    const url = URL.parse('https:' + match[1])
    if (!url || url.username || url.password) continue
    const path = url.href.endsWith('/') ? url.href : url.href + '/'
    if (!Object.values(registries).some(address => address.startsWith(path))) continue
    const value = match[3]!.replace(/^(['"])(.*)\1$/, '$2').replaceAll(/\$\{([^}]+)\}/g, (all, name) => process.env[name] ?? all)
    if (value && !/[$][{]|[\r\n]/.test(value)) byPath.getOrInsertComputed(path, () => ({}))[match[2]!] = value
  }

  const auth: Record<string, string> = {}
  for (const registry of Object.values(registries)) {
    const path = byPath.keys().filter(prefix => registry.startsWith(prefix)).toArray().toSorted((a, b) => b.length - a.length)[0]
    if (!path) continue
    const { _authToken, _auth, username, _password } = byPath.get(path)!
    if (_authToken) auth[path] = 'Bearer ' + _authToken
    else if (_auth) auth[path] = 'Basic ' + _auth
    else if (username && _password) {
      try {
        const password = Uint8Array.fromBase64(_password)
        auth[path] = 'Basic ' + Buffer.concat([Buffer.from(username + ':'), password]).toBase64()
      } catch {
        throw new Error('Check your npm sign-in for ' + new URL(path).host + '.')
      }
    }
  }
  return auth
}
