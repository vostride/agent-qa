import { lstat, mkdir, opendir, readlink, unlink } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { digest, directory } from '../../store/files.ts'
import type { Lock } from './lock.ts'
import { inside, packageName } from './manifest.ts'

export const limits = { bytes: 256 * 1024 ** 2, files: 50_000 }

// The only links npm can create are the project’s own. Check and remove them
// before taking anything out of the container. The runner makes them again.
export async function tree(root: string, signal: AbortSignal, options: { copy?: string; lock?: Lock; total?: typeof limits } = {}) {
  const { copy, lock, total = { files: 0, bytes: 0 } } = options
  const folders = ['']
  for (const path of folders) {
    const folder = await directory(join(root, path))
    if (copy) await mkdir(join(copy, path), { recursive: true })
    for await (const entry of await opendir(folder)) {
      signal.throwIfAborted()
      const file = join(path, entry.name)
      if (copy && !entry.isSymbolicLink() && ['node_modules', '.git', '.npmrc'].includes(entry.name)) continue
      if (++total.files > limits.files) throw new Error('The packages have too many files.')
      if (!inside(file)) throw new Error('The packages have an invalid file name.')
      const from = join(root, file)
      // An extra library in an archive could shadow the copy higher in the tree.
      if (lock && !Object.hasOwn(lock.packages, file)) {
        const name = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^@/][^/]*)$/.exec(file)?.[1]
        if (name) throw new Error('The lock is missing an installed package' + (packageName(name) ? ' named ' + name : '') + '.')
      }
      if (entry.isSymbolicLink() && lock?.packages[file]?.link === true) {
        const target = String(lock.packages[file].resolved)
        if (await readlink(from) !== relative(dirname(file), target)) throw new Error('npm linked a package to the wrong folder.')
        await unlink(from)
      } else if (entry.isDirectory()) {
        folders.push(file)
      } else {
        const info = await lstat(from)
        if (!info.isFile() || info.nlink !== 1) throw new Error('Use only ordinary files without links in a package.')
        total.bytes += info.size
        if (total.bytes > limits.bytes) throw new Error('The packages are too large.')
        if (copy) await digest(from, signal, join(copy, file))
      }
    }
  }
}
