import { execFileSync } from 'node:child_process'
import { cp, mkdtempDisposable, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import type { Asked } from '../../packages/protocol/src/cases.ts'

type Sample = { base: string; change: string; fix?: string } & Pick<Asked, 'recipe'> & Partial<Pick<Asked, 'accessibility' | 'earlier' | 'request'>>

// Nothing in the folder names the sample, or whoever verifies it could guess what to expect
export async function pair({ base, change, fix, earlier, recipe, request, accessibility }: Sample) {
  const source = await realpath(base)
  const { path, remove } = await mkdtempDisposable(join(await realpath(tmpdir()), 'vostride-'))
  const [before, after, file, body] = [join(path, 'before'), join(path, 'after'), join(path, 'check.json'), join(path, 'body')]
  // Personal settings could change whitespace. Inside a repository, `git apply` can skip a patch and still end with 0
  const env = { PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: path, GIT_CONFIG_NOSYSTEM: '1' }
  const git = (args: string[], input?: Buffer) => execFileSync('git', args, { cwd: after, env, input, encoding: 'utf8', stdio: 'pipe' })
  try {
    const copy = { recursive: true, verbatimSymlinks: true, filter: (entry: string) => basename(entry) !== '.git' }
    await cp(source, before, copy)
    await cp(before, after, copy)
    git(['apply', resolve(change)])
    if (fix) git(['apply', resolve(fix)])

    const mail = await readFile(fix ?? change)
    const subject = /^Subject: (.*)/m.exec(git(['mailinfo', '-b', body, '/dev/null'], mail))?.[1]
    // Without a subject it is a plain diff, and a note above that is not meant for whoever verifies it
    const message = subject ? `${subject}\n\n${await readFile(body, 'utf8')}`.trim() : ''
    await rm(body)

    const input = { version: 1, before: 'before', after: 'after', message, recipe, request, accessibility, earlier: earlier && relative(path, earlier) }
    await writeFile(file, `${JSON.stringify(input, null, 2)}\n`)
    return { file, before, after, [Symbol.asyncDispose]: remove }
  } catch (error) {
    await remove()
    throw error
  }
}
