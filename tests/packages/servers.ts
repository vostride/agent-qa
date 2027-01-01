import { execFileSync } from 'node:child_process'
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { docker, remove, withoutProxies } from '../../packages/runner/src/rooms/docker.ts'

// Put the real docker client on a closed network for these tests. Even the Git
// that stands in for the person's runs there, with a home and a sign-in of its own.
export async function servers() {
  const real = execFileSync('sh', ['-c', 'command -v docker'], { encoding: 'utf8' }).trim()
  const bin = await mkdtempDisposable(join(tmpdir(), 'ink-'))
  const id = 'ink-' + crypto.randomUUID()
  const run = (...args: string[]) => docker(['exec', id, ...args])
  const close = async () => {
    await remove(id)
    await bin.remove()
  }
  try {
    await docker([
      'run', '--detach', '--name', id, '--network', 'none', '--init', '--user', 'node', '--workdir', '/tmp', '--env', 'HOME=/tmp',
      ...withoutProxies, 'node:26', 'sleep', '600',
    ])
    const input = Readable.from([await readFile(join(import.meta.dirname, 'server.ts'))])
    await docker(['exec', '--interactive', id, 'sh', '-c', 'cat > server.ts'], { input })
    await docker(['exec', '--detach', id, 'sh', '-c', 'node server.ts >out 2>&1; touch stopped'])
    await run('sh', '-c', 'until test -f requests; do if test -f stopped; then cat out >&2; exit 1; fi; sleep 0.1; done')
    const script = (name: string, text: string) => writeFile(join(bin.path, name), '#!/bin/sh\nset -eu\n' + text, { mode: 0o755 })
    await script('docker', [
      'client="' + real + '"',
      'case "$1" in',
      '  create) shift; created=$("$client" create --network container:' + id + ' -e NODE_EXTRA_CA_CERTS=/tmp/ca.pem -e GIT_SSL_CAINFO=/tmp/ca.pem "$@")',
      '    if test -f "$0.drop"; then rm "$0.drop"; echo "$created" > "$0.active"; exit 1; fi',
      '    echo "$created" ;;',
      '  start) echo "$2" > "$0.active"; "$client" "$@"; "$client" exec ' + id + ' cat server.pem | "$client" exec -i "$2" sh -c "cat >/tmp/ca.pem" ;;',
      '  *) exec "$client" "$@" ;;',
      'esac',
    ].join('\n'))
    await script('git', [
      'test -z "${VOSTRIDE_INK__KEY+x}"',
      'test "$GIT_TERMINAL_PROMPT" = 0',
      'case "$GIT_SSH_COMMAND" in *BatchMode=yes*) ;; *) exit 2 ;; esac',
      'repo=/tmp/$(basename "$GIT_DIR")',
      'exec "' + real + '" exec -i -e GIT_DIR="$repo" -e GIT_TERMINAL_PROMPT=0 -e GIT_SSL_CAINFO=/tmp/server.pem ' +
        '-e "GIT_SSH_COMMAND=$GIT_SSH_COMMAND" -e GIT_SSH_VARIANT=ssh -e PATH=/tmp:/usr/bin:/bin ' + id + ' git "$@"',
    ].join('\n'))
    const config = join(bin.path, 'npmrc')
    await writeFile(config, [
      '//127.0.0.1:23160/private/:_authToken=$' + '{INK_TOKEN}',
      '//127.0.0.2:23160/:_authToken=wrong-address',
      'ignore-scripts=false',
    ].join('\n'))
    const env = {
      PATH: bin.path + ':' + process.env.PATH, VOSTRIDE_INK__KEY: 'local-only',
      INK_TOKEN: 'sky-blue', NPM_CONFIG_USERCONFIG: config, npm_config_userconfig: config,
    }
    const origin = '127.0.0.1:23160'
    const registries = { registry: 'https://' + origin + '/public/', '@ink:registry': 'https://' + origin + '/private/' }
    const current = async () => (await readFile(join(bin.path, 'docker.active'), 'utf8')).trim()
    const dropCreateReply = () => writeFile(join(bin.path, 'docker.drop'), '')
    return { origin, registries, env, run, current, dropCreateReply, requests: () => run('cat', 'requests'), [Symbol.asyncDispose]: close }
  } catch (error) {
    await close()
    throw error
  }
}
