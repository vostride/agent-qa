import { docker } from './docker.ts'

// Runs on the image's Node, which can be an old one.
async function stop(mark: string) {
  const { appendFileSync, existsSync, readFileSync, readdirSync, readlinkSync, statSync } = await import('node:fs')
  const { setTimeout } = await import('node:timers/promises')

  const sockets = new Set<number>()
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    if (!existsSync(table)) continue
    for (const row of readFileSync(table, 'utf8').split('\n')) {
      const [, local, , state, , , , , , inode] = row.trim().split(/\s+/)
      if (state === '0A' && local!.endsWith(':1F90')) sockets.add(Number(inode))
    }
  }
  const listens = (pid: number) => readdirSync(`/proc/${pid}/fd`).some(fd => {
    const file = statSync(`/proc/${pid}/fd/${fd}`, { throwIfNoEntry: false })
    return file?.isSocket() && sockets.has(file.ino)
  })

  function processes() {
    // eslint-disable-next-line unicorn/no-array-sort -- Node 18 in an app's image has no toSorted.
    const pids = readdirSync('/proc').map(Number).filter(Boolean).sort((a, b) => a - b)
    return pids.flatMap(pid => {
      try {
        const command = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
        const status = readFileSync(`/proc/${pid}/status`, 'utf8')
        const parent = Number(/^PPid:\s*(\d+)/m.exec(status)![1])
        // One bit for each signal it handles. SIGTERM is the 15th.
        const handled = Number('0x' + /^SigCgt:.*(\w{4})$/m.exec(status)![1])
        // One that has ended keeps its place without a command until its parent notices.
        return command ? { pid, parent, command, handlesStop: (handled & 0x4000) !== 0 } : []
      } catch {
        return [] // It has just ended.
      }
    })
  }
  const file = (pid: number, fd: number) => {
    try { return readlinkSync(`/proc/${pid}/fd/${fd}`) } catch { return '' }
  }
  const printsInto = (pid: number, reader: number) =>
    file(reader, 0).startsWith('pipe:') && [1, 2].some(fd => file(pid, fd) === file(reader, 0))
  function send(pid: number, signal: NodeJS.Signals) {
    try { process.kill(pid, signal) } catch { /* It has just ended. */ }
  }

  // Workers can inherit the listening socket. In a fresh container the server has the lower PID.
  const before = processes()
  const server = before.find(({ pid }) => pid !== process.pid && listens(pid))
  if (!server) throw Error('The app was no longer listening on port 8080.')
  const first = before.find(({ parent }) => parent === 1)!.pid
  const known = new Set(before.map(({ command }) => command))

  async function end(pids: number[], shells: { pid: number; below: number[] }[] = []) {
    // A shell can exit with its foreground command and cut short a background worker's last write.
    for (const { pid } of shells) send(pid, 'SIGSTOP')
    for (const pid of pids) send(pid, 'SIGTERM')
    const limit = AbortSignal.timeout(10_000)
    // supervisord takes a second to start a server again, and a signal in that moment gets lost.
    for (let quiet = 0; quiet < 20; quiet++) {
      await setTimeout(100)
      const now = processes()
      const runs = (pid: number) => now.some(one => one.pid === pid)
      for (const { pid, below } of shells) if (!below.some(runs)) send(pid, 'SIGCONT')
      // A script can still save something after its server. That is a command which did not run before.
      if (!pids.some(runs) && !now.some(({ command }) => !known.has(command))) continue
      if (limit.aborted) send(first, 'SIGKILL')
      quiet = -1
    }
  }

  for (const stream of [1, 2]) appendFileSync(`/proc/1/fd/${stream}`, mark)
  await end([server.pid])

  // Whoever started the server comes next, such as node --watch behind npm. nginx may have left its script.
  const parents: number[] = []
  for (let { parent } = server; parent > 1; { parent } = before.find(({ pid }) => pid === parent)!) parents.push(parent)
  // The container ends with its first process and takes this one along.
  let last: number | undefined
  for (;;) {
    const now = processes()
    const waiting = parents.filter(pid => now.some(one => one.pid === pid))
    const shells: { pid: number; below: number[] }[] = []
    // A shell does not pass SIGTERM on and takes its commands along, so they come first. npm only tells its shell.
    function commands(pid: number): number[] {
      const children = now.filter(({ parent }) => parent === pid)
      if (!children.length || pid === last) return [pid]
      if (now.find(one => one.pid === pid)!.handlesStop) {
        const starter = children.find(child => waiting.includes(child.pid))
        if (starter) return commands(starter.pid)
        if (children.length !== 1 || children[0]!.handlesStop) return [pid]
      }
      const below = children.flatMap(child => commands(child.pid))
      // What the shell prints into, as after exec > >(tee log), has to outlive the shell too.
      if (children.length > 1) shells.push({ pid, below: below.filter(child => !printsInto(pid, child)) })
      return below
    }
    // In tail | worker | tee the worker reads from tail but still needs tee while it saves.
    let pending = commands(waiting.at(-1) ?? first)
    const all = now.map(one => one.pid)
    const ready = (writers: number[]) => {
      const group = pending.filter(pid => !writers.some(writer => writer !== pid && printsInto(writer, pid)))
      return group.length ? group : undefined
    }
    while (pending.length) {
      // A paused shell can hold the input open. Then follow just the pipes between its commands.
      const group = ready(all) ?? ready(pending) ?? pending
      await end(group, shells)
      pending = pending.filter(pid => !group.includes(pid))
    }
    last = waiting[0] ?? first
  }
}

// Stop the server itself. If Docker stops npm or a shell first, it can cut short the last write or hide its failure.
// In the container, match the listening socket on port 8080 to its process, even when that process has children.
// supervisord, node --watch or an app behind nginx goes on without it. Then end that too, from the inside out.
export const stopServer = (container: string, mark: string, signal: AbortSignal) => docker([
  'exec', '--env', 'NODE_OPTIONS=', container, 'node', '--input-type=module', '--eval', `await (${stop})(${JSON.stringify(mark)})`,
], { signal })
