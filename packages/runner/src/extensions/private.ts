import { lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { regular } from '../store/files.ts'
import { projectOf } from './git.ts'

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

// A JSON list in ~/.vostride, such as keys.json. It is read and replaced as a whole. `decode` gives nothing if a row doesn't fit.
export function privateFile<Row>(name: string, decode: (value: unknown) => Row[] | undefined) {
  const unreadable = `Cannot read ~/.vostride/${name}. Check its contents and make sure only you can access the folder and file.`

  async function load(folder: string): Promise<Row[]> {
    let rows
    try {
      await using file = await regular(join(folder, name))
      const info = await file.stat()
      if (info.uid === process.geteuid!() && info.nlink === 1 && !(info.mode & 0o077)) rows = decode(JSON.parse(await file.readFile('utf8')))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      // Even a JSON error can quote a key, so none of them is passed on.
    }
    if (!rows) throw new Error(unreadable)
    return rows
  }

  // Take the next file before reading the old one, so two writers cannot lose each other's changes.
  async function reserve(next: string) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await open(next, 'wx', 0o600)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        if (attempt >= 100) {
          throw new Error(`If nothing else is saving to it, remove the unfinished ~/.vostride/${name}.part and try again.`, { cause: error })
        }
        await wait(20)
      }
    }
  }

  return {
    async read() {
      let folder
      try {
        folder = await privateHome()
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw new Error(unreadable, { cause: error })
      }
      return await load(folder)
    },
    async change(project: string, edit: (rows: Row[]) => Row[]) {
      const folder = await privateHome(project)
      const path = join(folder, name)
      const next = path + '.part'
      await using file = await reserve(next)
      try {
        const text = JSON.stringify(edit(await load(folder)), null, 2)
        // What could not be read again would lock everybody out of the whole file.
        if (!decode(JSON.parse(text))) throw new Error(`This does not fit into ~/.vostride/${name}, so nothing was saved.`)
        await file.writeFile(text + '\n')
        await file.sync()
        await rename(next, path)
      } catch (error) {
        await rm(next, { force: true })
        throw error
      }
    },
  }
}
