import type { Attempt } from '@vostride/protocol/base'
import { parentFolder } from './data.ts'
import { docker, DockerError, imageInfo, remove, withoutProxies, type Image } from './docker.ts'
import { ownership } from './owner.ts'

const isolation = [
  ['--init'],
  ['--cap-drop', 'ALL'],
  ['--security-opt', 'no-new-privileges'],
  ['--memory', '512m'],
  ['--cpus', '1'],
].flat()

export async function options(run: string, attempt: { id: string }, signal: AbortSignal) {
  return [
    '--label', `vostride.run=${run}`, '--label', `vostride.attempt=${attempt.id}`, '--pull', 'never',
    ...await ownership(signal), ...isolation, ...withoutProxies,
  ]
}

// The same name in two images need not mean the same user. Ask in isolation, without the build or its data.
async function account(image: Image, flags: string[], signal: AbortSignal) {
  const id = `vostride-${crypto.randomUUID()}`
  try {
    await docker([
      'create', '--name', id, ...flags, '--network', 'none', '--user', 'node', '--entrypoint', 'node', '--env', 'NODE_OPTIONS=',
      image.id, '--print', 'process.getuid() + ":" + process.getgid()',
    ])
    const user = await docker(['start', '--attach', id], { signal })
    if (!/^[1-9]\d*:\d+$/.test(user)) throw new DockerError('Cannot find the user and group of node in the app image.')
    return user
  } catch (error) {
    delete image.account
    throw error
  } finally {
    await remove(id)
  }
}

// One anonymous volume for the lifetime of an attempt, including all its replacements, and one network if it has extensions.
type Setup = { run: string, attempt: Attempt, image: string, appImage: string, extensions: boolean, signal: AbortSignal }
export async function hold({ run, attempt, image, appImage, extensions, signal }: Setup) {
  const [flags, info] = await Promise.all([options(run, attempt, signal), imageInfo(appImage, signal)])
  // docker cp -a makes the container user the owner of the restored files, including those on the shared volume.
  const user = await (info.account ??= account(info, flags, signal))
  const id = `vostride-${crypto.randomUUID()}`
  signal.throwIfAborted()
  await using opened = new AsyncDisposableStack()
  opened.defer(() => remove(id))
  // Wait for create even on cancellation, so removal cannot overtake it.
  await docker([
    'create', '--name', id, ...flags, '--label', 'vostride.holder=true', '--user', user,
    '--network', 'none', '--volume', parentFolder, '--entrypoint', '', image, 'sleep', 'infinity',
  ])
  // Only extensions share the app's network. The volume needs no running container, and starting one costs the most time.
  if (extensions) await docker(['start', id], { signal })
  const network = extensions ? `container:${id}` : 'none'
  const join = (user: string) => [...flags, '--user', user, '--network', network, '--volumes-from', id]
  const resources = opened.move()
  return {
    id, image, network, app: join('node'), extension: join(user),
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  }
}
export type Holder = Awaited<ReturnType<typeof hold>>
