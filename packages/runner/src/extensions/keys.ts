import { lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { Name } from '@vostride/protocol/extension'
import { regular } from '../store/files.ts'
import { address } from './address.ts'
import { projectOf } from './git.ts'

type Request = { project: string; extension: string; key: string; origin: string }
type Saved = Request & { value: string }
type Result = { value: string; from: 'home' | 'ci' } | { problem: string }

const badName = 'Use lowercase letters and digits, with single hyphens between them, for extension and key names.'
const unreadable = 'Cannot read ~/.vostride/keys.json. Check its contents and make sure only you can access the folder and file.'

const name = (value: unknown) => Name.safeParse(value).success

function valid(value: string) {
  return typeof value === 'string' && !!value.trim() && !/\p{Cc}/u.test(value)
}

export async function privateHome(project?: string) {
  const home = homedir()
  if (!isAbsolute(home)) throw new Error('Cannot find your home folder.')
  const root = await realpath(home)
  const folder = join(root, '.vostride')
  if (project !== undefined) {
    if (folder.startsWith(project + '/') || folder === project || await projectOf(root) === project) {
      throw new Error('Keep your home folder outside the project so the build cannot include your keys.')
    }
    await mkdir(folder, { recursive: true, mode: 0o700 })
  }
  const info = await lstat(folder)
  if (!info.isDirectory() || info.uid !== process.geteuid!()) {
    throw new Error('Use a folder you own at ~/.vostride. It cannot be a link.')
  }
  if (info.mode & 0o077) throw new Error('Make ~/.vostride private with chmod 700 ~/.vostride.')
  return folder
}

function same(a: Request, b: Request) {
  return a.project === b.project && a.extension === b.extension && a.key === b.key
}

function decode(contents: string): Saved[] {
  try {
    const rows: unknown = JSON.parse(contents)
    if (Array.isArray(rows) && rows.every(row => typeof row?.project === 'string' &&
        name(row.extension) && name(row.key) && address(row.origin).origin === row.origin && valid(row.value))) return rows
  } catch {
    // Even a JSON error can quote the key.
  }
  throw new Error(unreadable)
}

async function saved(path: string) {
  try {
    await using file = await regular(path)
    const info = await file.stat()
    if (info.uid !== process.geteuid!() || info.nlink > 1 || (info.mode & 0o077)) throw new Error(unreadable)
    return decode(await file.readFile('utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

export async function readKey(request: Request): Promise<Result> {
  const { extension, key } = request
  if (!name(extension) || !name(key)) return { problem: badName }
  let requested
  try {
    requested = address(request.origin)
  } catch {
    return { problem: 'The key needs a valid HTTP or HTTPS address.' }
  }
  const { origin, shown } = requested
  // No name has two hyphens in a row, so two underscores only stand between them. Keep team-chat/bot distinct from team/chat-bot.
  const variable = `VOSTRIDE_${extension}__${key}`.toUpperCase().replaceAll('-', '_')
  const input = process.env[variable]
  if (input !== undefined) {
    const parts = /^(\S+) +(\S+)$/.exec(input)
    const problem = `Give ${variable} the address and then the key, separated by a space.`
    if (!parts || !valid(parts[2]!)) return { problem }
    try {
      if (address(parts[1]!).origin !== origin) {
        return { problem: `${variable} is for a different address. Check it before sending a key to ${shown}.` }
      }
    } catch {
      return { problem }
    }
    return { value: parts[2]!, from: 'ci' }
  }

  let known
  try {
    known = (await saved(join(await privateHome(), 'keys.json'))).find(row => same(row, request))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { problem: unreadable }
  }
  const command = `pnpm extension key ${extension}`
  if (!known) return { problem: `No key “${key}” for ${shown}. Enter it with ${command}, or in CI set ${variable} to the address and the key. A key from CI cannot open or close tickets.` }
  if (known.origin !== origin) {
    return { problem: `The key “${key}” is for ${address(known.origin).shown}. To approve ${shown}, enter it again with ${command}.` }
  }
  return { value: known.value, from: 'home' }
}

// Take the next file before reading the old one, so two writers cannot lose each other’s changes.
async function reserve(next: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await open(next, 'wx', 0o600)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (attempt >= 100) {
        throw new Error('If no key is being saved, remove the unfinished ~/.vostride/keys.json.part and try again.', { cause: error })
      }
      await wait(20)
    }
  }
}

export async function saveKey({ project, extension, key, origin, value }: Saved) {
  if (!name(extension) || !name(key)) throw new Error(badName)
  if (!valid(value)) throw new Error('Give a nonempty key on one line.')
  const entry = { project, extension, key, origin: address(origin).origin, value }
  const path = join(await privateHome(project), 'keys.json')
  const next = path + '.part'
  await using file = await reserve(next)
  try {
    const rows = (await saved(path)).filter(row => !same(row, entry))
    rows.push(entry)
    await file.writeFile(JSON.stringify(rows, null, 2) + '\n')
    await file.sync()
    await rename(next, path)
  } catch (error) {
    await rm(next, { force: true })
    throw error
  }
}
