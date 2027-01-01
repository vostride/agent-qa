import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CannotBegin } from '../cannot-begin.ts'
import { projectOf, pullRequest } from '../extensions/git.ts'
import { privateFile } from '../extensions/private.ts'
import { settings } from './settings.ts'

// Who started something, where and for whom. None of it comes from a build or from the file of the check.
export type Invocation = {
  folder: string // where the command was called
  principal: string // the local account, or the job that a host has authenticated
  audience: 'private' | 'public' // who sees the output
  check?: string // the UUID of one full verification
  request?: string
  report?: string // the instruction to report for this one run
  host?: {
    project?: string // the one that it has authenticated, if its checkout lies elsewhere
    approved: boolean // somebody of this project wants these builds checked with its tools. For a fork nobody has said so yet
    caseUrl(project: string, run: string): string
    canRead(principal: string, project: string, run: string): Promise<boolean>
  }
}

// `commit`, and `branch` for the new one, as `revision` in extensions/git finds them, and `hash` once it has been copied
export type Build = { folder: string; commit?: string; hash?: string }

// An invocation once it is clear which project it may use for which two builds
export type Access = Invocation & {
  project: string
  base: Build
  head: Build & { branch?: string }
  outside?: string // why only a grant for exactly these two builds holds
  notice?: string
}

export const projectFor = async ({ folder, host }: Invocation) => host?.project ?? await projectOf(folder)

// Old builds that lay in the repository when they were checked. A repair gets their copy out of `runs/`.
const bases = privateFile('bases.json', (rows): { project: string; hash: string }[] | undefined => {
  if (Array.isArray(rows) && rows.every(row => typeof row?.project === 'string' && /^[a-f\d]{64}$/.test(row.hash))) return rows
})

const known = async (project: string, hash?: string) =>
  hash !== undefined && (await bases.read()).some(row => row.project === project && row.hash === hash)

export async function rememberBase({ project, base: { hash }, outside }: Access) {
  if (!hash || outside || await known(project, hash)) return
  await bases.change(project, rows => [...rows, { project, hash }])
}

async function keepApart(folder: string) {
  let home
  try {
    home = await realpath(join(homedir(), '.vostride'))
  } catch {
    return // There are no keys yet.
  }
  const build = await realpath(folder)
  if ((home + '/').startsWith(build + '/') || build.startsWith(home + '/')) {
    throw new CannotBegin(`${folder} also holds ~/.vostride with your keys. Check a folder without it.`)
  }
}

const belongs = 'A worktree of its repository does, a copy or a second clone does not.'

export async function accessFor(invocation: Invocation, before: Build, after: Access['head']): Promise<Access> {
  const { folder, host } = invocation
  await Promise.all([keepApart(before.folder), keepApart(after.folder)])
  const [here, old, changed] = await Promise.all([projectOf(folder), projectOf(before.folder), projectOf(after.folder)])
  const project = host?.project ?? here

  // Only our own repository can vouch for a commit. Any other folder is what its copy holds.
  const base = old === here ? before : { folder: before.folder, hash: before.hash }
  const head = changed === here ? after : { folder: after.folder, hash: after.hash }
  let outside, notice
  if (changed !== here) {
    outside = `The new build does not belong to the project from which this check was started. ${belongs}`
    const { connections, grants } = await settings(changed)
    if (connections.length || grants.length) notice = `To use the connected tools of its project, start the check from ${after.folder}.`
  } else if (host) {
    if (!host.approved) outside = 'Nobody in this project has approved these builds.'
  } else {
    const pull = await pullRequest()
    if (pull && !pull.sameRepository) outside = `This pull request may come from a fork. ${pull.variable} is set, and nothing shows that both sides are this repository.`
  }
  if (!outside && old !== here && !await known(project, before.hash)) {
    outside = `The old build does not belong to this project, and no earlier check of it used it. ${belongs}`
  }
  return { ...invocation, project, base, head, outside, notice }
}
