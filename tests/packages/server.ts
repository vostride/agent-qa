// Runs on loopback in a container with no external network.
import { execFileSync, spawn } from 'node:child_process'
import { hash } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer } from 'node:https'
import { join } from 'node:path'

const origin = 'https://127.0.0.1:23160'
const other = 'https://127.0.0.2:23160'
execFileSync('openssl', [
  'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', 'server.key', '-out', 'server.pem',
  '-subj', '/CN=packages', '-addext', 'subjectAltName=IP:127.0.0.1,IP:127.0.0.2',
], { stdio: 'ignore' })

const scripts = { preinstall: 'exit 91', install: 'exit 92', postinstall: 'exit 93', prepare: 'exit 94' }
const sdk = { '@vostride/sdk': '^0.4.0' }
const files = new Map<string, Buffer>()
const docs = new Map<string, { name: string; versions: Record<string, object>; time: Record<string, string>; 'dist-tags': { latest: string } }>()
function publish(name: string, version: string, fields: object = {}, hours = 48) {
  const prefix = name.startsWith('@ink/') ? '/private/' : '/public/'
  const key = name === '@ink/pad' ? '/private/files/pad.tgz' : prefix + name + '/-/' + name.split('/').at(-1) + '-' + version + '.tgz'
  const folder = 'pack/' + name + '-' + version
  const manifest = { name, version, scripts, ...fields }
  mkdirSync(join(folder, 'package'), { recursive: true })
  writeFileSync(join(folder, 'package/package.json'), JSON.stringify(manifest))
  writeFileSync(join(folder, 'package/index.js'), JSON.stringify(name + '@' + version))
  if (name === 'linked') symlinkSync('index.js', join(folder, 'package/link'))
  if (name === 'box') {
    mkdirSync(join(folder, 'package/node_modules/card'), { recursive: true })
    writeFileSync(join(folder, 'package/node_modules/card/package.json'), JSON.stringify({ name: 'card', version: '1.0.0' }))
  }
  const archive = execFileSync('tar', ['-czf', '-', '-C', folder, 'package'])
  files.set(key, archive)
  const doc = docs.getOrInsertComputed(prefix + name, () => ({ name, versions: {}, time: {}, 'dist-tags': { latest: version } }))
  doc['dist-tags'].latest = version
  doc.time[version] = Temporal.Now.instant().subtract({ hours }).toString()
  doc.versions[version] = { ...manifest, dist: { tarball: origin + key, integrity: 'sha512-' + hash('sha512', archive, 'base64') } }
}

publish('dye', '1.0.0')
publish('dye', '1.1.0', {}, 2)
publish('line', '1.0.0', { dependencies: { dye: '^1' } })
publish('line', '1.1.0', { dependencies: { tip: '2.0.0', dye: '^1' } }, 2)
publish('tip', '2.0.0', { dependencies: { point: '1.0.0' } }, 2)
publish('point', '1.0.0', {}, 1)
publish('@ink/press', '1.2.0', { dependencies: { dye: '^1' }, peerDependencies: sdk })
publish('@ink/pad', '1.0.0')
publish('linked', '1.0.0')
publish('palette', '1.0.0', { dependencies: { blue: 'npm:dye@1.0.0' } })
publish('box', '1.0.0', { dependencies: { card: '1.0.0' }, bundleDependencies: ['card'] })
publish('paper', '1.0.0', { optionalDependencies: { snow: '1.0.0' } })
publish('snow', '1.0.0', { os: ['darwin'] })
publish('torn', '1.0.0')
publish('waiting', '1.0.0')
publish('wander', '1.0.0', { dependencies: { other: other + '/outside.tgz' } })

const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Painter', '-c', 'user.email=artist@example.test', ...args], { encoding: 'utf8' })
git('init', '-q', 'paint.git')
mkdirSync('paint.git/tools')
writeFileSync('paint.git/other', 'outside')
writeFileSync('paint.git/package.json', JSON.stringify({ name: 'paint', version: '1.0.0', scripts }))
writeFileSync('paint.git/tools/package.json', JSON.stringify({
  name: 'brush', version: '1.4.0', scripts, dependencies: { dye: '^1' }, devDependencies: { unused: '*' }, peerDependencies: sdk,
}))
writeFileSync('paint.git/tools/index.ts', 'first')
git('-C', 'paint.git', 'add', '.')
git('-C', 'paint.git', 'commit', '-qm', 'First')
git('-C', 'paint.git', 'tag', '-am', 'Release', 'v1.10')
writeFileSync('paint.git/tools/index.ts', 'second')
git('-C', 'paint.git', 'commit', '-qam', 'Second')
git('-C', 'paint.git', 'tag', 'v1.9')
git('-C', 'paint.git', 'branch', 'later')
symlinkSync('index.ts', 'paint.git/tools/link')
git('-C', 'paint.git', 'add', '.')
git('-C', 'paint.git', 'commit', '-qm', 'With a link')
git('-C', 'paint.git', 'branch', 'linked')
git('-C', 'paint.git', 'checkout', '-q', 'later')
git('clone', '-q', '--bare', '--no-tags', 'paint.git', 'plain.git')
writeFileSync('.gitconfig', '[credential]\n helper = "!f() { echo username=ada; echo password=brush; }; f"\n')
// Stand in for the SSH transport, keeping Git's real upload and fetch on both sides.
// Like sshd without a setting for Git, it drops GIT_PROTOCOL.
writeFileSync('ssh', [
  '#!/bin/sh', 'unset GIT_DIR GIT_PROTOCOL', 'case "$*" in',
  '  *BatchMode=yes*"/ssh/paint.git"*|"-i sky "*BatchMode=yes*"\'home/paint.git\'"*) exec git-upload-pack /tmp/paint.git ;;',
  '  *) exit 1 ;;', 'esac',
].join('\n'), { mode: 0o755 })

function repository(request: IncomingMessage, response: ServerResponse, url: URL) {
  const child = spawn('git', ['http-backend'], { env: {
    PATH: process.env.PATH, GIT_PROJECT_ROOT: '/tmp', GIT_HTTP_EXPORT_ALL: '1',
    PATH_INFO: url.pathname.replace(/^\/[^/]+\//, '/'), QUERY_STRING: url.search.slice(1),
    REQUEST_METHOD: request.method, CONTENT_TYPE: request.headers['content-type'], GIT_PROTOCOL: String(request.headers['git-protocol'] ?? ''),
  } })
  child.stdin.on('error', () => {})
  request.pipe(child.stdin)
  let buffer = Buffer.alloc(0)
  child.stdout.on('data', chunk => { buffer = Buffer.concat([buffer, chunk]) })
  child.stdout.on('end', () => {
    const end = buffer.indexOf('\r\n\r\n')
    if (end === -1) return response.writeHead(500).end()
    for (const line of buffer.toString('utf8', 0, end).split('\r\n')) {
      const [name, value] = line.split(': ')
      if (name === 'Status') response.statusCode = Number.parseInt(value!)
      else response.setHeader(name!, value!)
    }
    response.end(buffer.subarray(end + 4))
  })
}

const tls = { key: readFileSync('server.key'), cert: readFileSync('server.pem') }
createServer(tls, (request, response) => {
  const url = new URL(request.url!, 'https://' + request.headers.host)
  const path = decodeURIComponent(url.pathname)
  const { authorization } = request.headers
  appendFileSync('requests', [url.hostname, path, authorization ? 'signed' : 'anonymous', request.method].join(' ') + '\n')
  if (url.origin === other) return response.end(files.get(path) ?? '{}')
  if (path.includes('paint.git/') || path.includes('plain.git/')) {
    if (/^\/(denied|ssh)\//.test(path) || (path.startsWith('/private/') && authorization !== 'Basic ' + Buffer.from('ada:brush').toBase64())) {
      return response.writeHead(401, { 'www-authenticate': 'Basic realm="paint"' }).end()
    }
    if (path.startsWith('/move/')) {
      if (!authorization) return response.writeHead(401, { 'www-authenticate': 'Basic realm="paint"' }).end()
      return response.writeHead(302, { location: other + path }).end()
    }
    return repository(request, response, url)
  }
  if (path.startsWith('/private/') && authorization !== 'Bearer sky-blue') return response.writeHead(401).end('{}')
  if (path === '/public/waiting') return
  if (files.has(path)) {
    if (path.startsWith('/private/')) return response.writeHead(302, { location: other + path }).end()
    if (path.startsWith('/public/torn/')) return response.end(files.get(path)!.subarray(0, 12))
    return response.end(files.get(path))
  }
  if (!docs.has(path)) return response.writeHead(404).end('{}')
  response.setHeader('content-type', 'application/json')
  response.end(JSON.stringify(docs.get(path)))
}).listen(23160, '0.0.0.0', () => writeFileSync('requests', ''))
