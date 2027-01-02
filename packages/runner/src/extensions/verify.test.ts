import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtempDisposable, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { setTimeout } from 'node:timers/promises'
import { expect, test } from 'vitest'
import { fakeClaude } from '../../../../tests/claude/fake.ts'
import { render } from '../report.ts'
import { docker, remove as removeContainer } from '../rooms/docker.ts'
import { reap } from '../rooms/owner.ts'
import { loadRun } from '../store.ts'
import { bugs } from './bugs.ts'

const webhook = await readFile(new URL('../../../../examples/webhooks.ts', import.meta.url), 'utf8')
const request = 'Each new issue sends one notification.'
const row = { Event: 'released', Title: 'The estuary' }
const recipe = {
  image: 'node:24', start: ['node', 'server.mjs', '{port}', '{webhooks.host}'],
  environment: { HOOK_PORT: '{webhooks.port}' }, ready: 'Listening on {port}',
}
const sample = {
  expectation: { version: 1, id: 'release', says: request, sources: [{ from: 'request', words: request }] },
  recording: {
    version: 1, expectation: 'release', ifBroken: 'Subscribers do not get exactly one notification',
    steps: [{ as: 'visitor', do: 'request', method: 'POST', path: '/issues', deciding: true }],
    readings: { sent: { as: 'visitor', read: 'webhooks calls' } },
    checks: [{ id: 'once', reading: 'sent', equals: [row] }],
  },
}
type Change = 'sent twice' | 'without its title'
const server = (change?: Change) => `
import { createServer } from 'node:http'
const [port, host] = process.argv.slice(2)
const article = { title: ${change === 'without its title' ? 'undefined' : "'The estuary'"} }
const send = () => fetch('http://' + host + ':' + process.env.HOOK_PORT + '/hook', {
  method: 'POST', body: JSON.stringify({ event: 'released', article }),
})
createServer(async (request, reply) => {
  if (request.url === '/issues') {
    await send()
    if (${change === 'sent twice'}) setTimeout(send, 300)
  }
  reply.end('Issue desk')
}).listen(port, '127.0.0.1', () => console.log('Listening on ' + port))`

async function desk(source?: string, change?: Change, extra?: string) {
  const { path, remove } = await mkdtempDisposable(join(await realpath(tmpdir()), 'issues-'))
  for (const name of ['old', 'new']) {
    const extensions = join(path, name, '.vostride/extensions')
    await mkdir(extensions, { recursive: true })
    const file = name === 'old' ? source : 'throw new Error("Do not load the new reader")'
    if (file) await writeFile(join(extensions, 'webhooks.ts'), file)
    if (extra) await writeFile(join(extensions, 'meter.ts'), extra)
    await writeFile(join(path, name, 'server.mjs'), server(name === 'new' ? change : undefined))
  }

  async function check(mode: 'change' | 'repair' | 'interrupt' | 'creating' | 'killed' | 'offline' = 'change', recording: object = sample.recording, others: object[] = []) {
    const repair = mode === 'repair'
    const folder = join(path, 'runs', repair ? '2' : '1')
    const journal = join(folder, 'events.jsonl')
    const firstSession = join(path, repair ? 'repair-session' : 'first-session')
    await using fake = await fakeClaude(async ({ init, tools, call, request, finish }, { firstSession, journal }) => {
      const { appendFile, constants, copyFile } = await import('node:fs/promises')
      await appendFile(firstSession + '.jobs', request)
      try {
        await copyFile(journal, firstSession, constants.COPYFILE_EXCL)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      init()
      if (tools.includes('promises')) {
        await call('promises', { entries: [], irrelevant: true, exclusions: [
          { says: 'Other routes', reason: 'Only the issue notification changed.', sources: [] },
        ] })
      } else if (tools.includes('review')) {
        const sent = JSON.parse(request)
        const job = JSON.parse(sent.message?.content[0].text ?? request)
        await call('diff', {})
        if (job.messages.length > 1) await call('diff', { since: 'previous' })
        const covered = job.attempts.map((a: { expectation: string, readings: { id: string }[] }) =>
          ({ expectation: a.expectation, restsOn: a.readings.map(r => r.id) }))
        await call('review', {
          diffRead: true, gaps: [], covered, irrelevant: !covered.length,
          ...(!covered.length && { because: 'Only the webhook extension changed. The app code stayed the same.' }),
        })
      }
      finish()
    }, { firstSession, journal })
    const input = repair
      ? { after: 'old', earlier: 'runs/1', message: 'Send a single notice' }
      : { after: 'new', request, message: 'Queue notifications', cases: [{ ...sample, recording }, ...others] }
    // Without a way to the registry, and with a recipe that leads the app to no extension.
    const offline = mode === 'offline'
    if (offline) {
      await writeFile(join(path, 'docker'), `#!/bin/sh
export PATH='${process.env.PATH}'
case "$*" in *node:26-slim*) echo 'No route to the registry' >&2; exit 1;; esac
exec docker "$@"`, { mode: 0o700 })
    }
    if (mode === 'creating') {
      // The daemon has created the extension container, but its client never gets to report success.
      await writeFile(join(path, 'docker'), `#!/bin/sh
export PATH='${process.env.PATH}'
case "$*" in
  create*"--network container:"*)
    docker "$@" || exit 1
    kill -INT "$PPID"
    sleep 0.05
    kill -INT "$PPID"
    kill -TERM $$
    ;;
esac
exec docker "$@"`, { mode: 0o700 })
    }
    const own = offline ? { ...recipe, start: ['node', 'server.mjs', '{port}'], environment: {} } : recipe
    await writeFile(join(path, 'check.json'), JSON.stringify({ version: 1, before: 'old', recipe: own, ...input }))
    const child = spawn(process.execPath, [join(import.meta.dirname, '../main.ts'), 'check.json'], {
      cwd: path, env: { ...process.env, PATH: (offline || mode === 'creating' ? path + ':' : '') + fake.PATH }, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
    })
    const done = Promise.all([text(child.stdout), text(child.stderr), once(child, 'close')])
    const containers = () => docker(['ps', '--all', '--quiet', '--filter', 'label=vostride.run=' + folder])
    if (mode === 'interrupt' || mode === 'killed') {
      const limit = AbortSignal.timeout(50_000)
      while (!limit.aborted && child.exitCode === null && (await containers()).split('\n').length < 4) await setTimeout(100)
      if (mode === 'killed') child.kill('SIGKILL')
      else {
        process.kill(-child.pid!, 'SIGINT')
        process.kill(-child.pid!, 'SIGINT')
      }
    }
    const [output, progress, [code]] = await done
    if (mode === 'killed') await reap(AbortSignal.timeout(10_000))
    const left = await containers()
    if (left) for (const id of left.split('\n')) await removeContainer(id)
    expect(left).toBe('')
    return { output, progress, code, folder, firstSession }
  }
  return { path, check, [Symbol.asyncDispose]: remove }
}

test('a second webhook after 300 ms breaks the check, and the repair replays before any model session', { timeout: 180_000 }, async () => {
  await using app = await desk(webhook, 'sent twice')
  const first = await app.check()
  expect(first.code, first.output + first.progress).toBe(1)
  const broken = await loadRun(first.folder)
  expect(existsSync(join(first.folder, 'seeds'))).toBe(false)
  expect(broken.cases).toMatchObject([{ answer: 'broken', failed: 2, tried: 2 }])
  expect(first.output).toContain('visitor reads “webhooks calls”')
  expect(first.output).toContain('Seen by the extension webhooks')
  expect(first.output).toContain('Expected   1 row')
  expect(first.output).toContain('Found      2 rows')
  expect(first.output).toContain('Extra      ' + JSON.stringify(row))
  expect(first.output).toContain('Old build  1 row')
  expect(first.output).not.toContain(JSON.stringify([row, row]))
  expect(first.output.trimEnd()).toBe(render(broken).trimEnd())
  const second = await app.check('repair')
  expect(second.code, second.output + second.progress).toBe(0)
  const repaired = await loadRun(second.folder)
  expect(repaired.cases).toMatchObject([{ answer: 'works', previous: { answer: 'broken', actual: [row, row] } }])
  const known = bugs(broken).found.map(({ identity }) => ({ id: 'duplicate', open: true, identity }))
  expect(bugs(repaired, known).proof.get('duplicate')).toEqual(repaired.cases[0]!.restsOn)
  expect(second.output).toContain('With the bug 2 rows, now 1 row')
  const beforeSearch = await readFile(second.firstSession, 'utf8')
  for (const reading of repaired.readings) expect(beforeSearch).toContain(reading.id)
})

test('a webhook without its title is broken, even if the case only reads the titles', { timeout: 120_000 }, async () => {
  await using app = await desk(webhook, 'without its title')
  const titles = {
    readings: { sent: { as: 'visitor', read: 'webhooks calls', column: 'Title' } },
    checks: [{ id: 'title', reading: 'sent', equals: ['The estuary'] }],
  }
  const { code, output, progress } = await app.check('change', { ...sample.recording, ...titles })
  expect(code, output + progress).toBe(1)
  expect(output).toContain('Found      “webhooks calls” returns no column “Title”, only Event.')
  expect(output).toContain('Old build  ["The estuary"]')
})

test.each([
  ['throws and the app exits', "throw new Error('Unknown subscriber')", 'Unknown subscriber (webhooks.ts:4)'],
  ['throws a long error after logging a request', `console.error('First request ' + 'x'.repeat(9000) + ' Log ends')
    throw new Error('Missing article number. ' + 'a'.repeat(20_000))`, 'Missing article number.', '(webhooks.ts:5)', 'Log ends'],
  ['answers with 500', "reply.writeHead(500).end()\n    setTimeout(() => console.error('Cannot notify the subscriber'), 50)", 'Cannot notify the subscriber'],
])('when the extension %s its own error explains the failure', { timeout: 120_000 }, async (_, action, ...details) => {
  await using app = await desk(`import { createServer } from 'node:http'
export default function (api) {
  api.on('test_start', ({ port }) => createServer((_, reply) => {
    ${action}
  }).listen(port))
}`)
  const checks = [...sample.recording.checks, { id: 'title', reading: 'sent', says: 'The estuary' }]
  const { code, folder, output, progress } = await app.check('change', { ...sample.recording, checks })
  expect(code, output + progress).toBe(2)
  for (const detail of details) expect(output.split(detail), output).toHaveLength(2)
  expect(output).not.toContain('First request')
  expect(output).not.toContain('old bug')
  const run = await loadRun(folder)
  expect(run.lastLook).toBe(true)
  expect(run.oldBugs).toEqual([])
  expect(run.attempts.some(t => t.failures?.some(f => f.kind === 'extension'))).toBe(true)
})

test('a failed and a silent service each explain one case and leave the next check intact', { timeout: 120_000 }, async () => {
  await using app = await desk(`import { createServer } from 'node:http'
export default api => {
  let account
  const sent = []
  api.registerStep('select', {
    description: 'Choose a subscriber', parameters: { name: 'Name', password: 'Password' },
    execute(input) { account = input },
  })
  api.on('test_start', ({ port }) => createServer((_, reply) => {
    if (account.name === 'late') return
    if (account.name === 'release') {
      console.error('No quota for ' + account.password)
      reply.writeHead(500).end()
      return
    }
    sent.push({ Event: 'released', Title: 'The estuary' })
    reply.end()
  }).listen(port))
  api.registerReading('calls', { description: 'Notices sent', execute: () => sent })
}`)
  function recording(name: string) {
    const select = { do: 'webhooks select', as: 'visitor', with: { name, password: 'river-bird' } }
    const home = { do: 'request', as: 'visitor', method: 'GET', path: '/' }
    return {
      ...sample.recording, expectation: name, steps: [select, home, ...sample.recording.steps],
      checks: [{ id: name + '-check', reading: 'sent', equals: [['released', 'The estuary']] }],
    }
  }
  const others = ['late', 'ready'].map(id => ({ expectation: { ...sample.expectation, id }, recording: recording(id) }))
  const { code, folder, output, progress, firstSession } = await app.check('change', recording('release'), others)
  expect(code, output + progress).toBe(2)
  expect(output).toContain('No quota for [private]')
  expect(output).toContain('The app has waited for webhooks since step 3. It got POST /hook and gave no answer.')
  expect(output.match(/gave no answer/g)).toHaveLength(1)
  const run = await loadRun(folder)
  expect(run.oldBugs).toEqual([])
  expect(run.attempts.find(t => t.check === 'late-check')?.failures).toMatchObject([{ kind: 'extension', step: 3 }])
  expect(run.cases).toMatchObject([
    { check: 'release-check', answer: 'could not check' }, { check: 'late-check', answer: 'could not check' },
    { check: 'ready-check', answer: 'works' },
  ])
  expect(output + progress + JSON.stringify(run)).not.toContain('river-bird')
  for (const file of [join(folder, 'events.jsonl'), firstSession + '.jobs']) {
    expect(await readFile(file, 'utf8')).not.toContain('river-bird')
  }
})

test('a price that a service never sends is not held against the app, and a waiting worker hides no crash', { timeout: 120_000 }, async () => {
  await using app = await desk(`import { createServer } from 'node:http'
export default api => {
  const people = []
  let worker
  api.on('test_start', ({ port }) => createServer(({ url }, reply) => {
    if (url === '/jobs') worker = reply
  }).listen(port))
  api.registerStep('job', { description: 'Hand out a job', execute() { worker.end('Print the poster') } })
  api.registerStep('invite', {
    description: 'Add somebody', parameters: { name: 'Name', role: 'Role', password: 'Password' },
    execute({ name, role, password }) { people.push({ Name: name, Role: role, Password: password, Note: 'role=' + role + ' password=' + password }) },
  })
  api.registerReading('people', { description: 'Who has which role', execute: () => people })
}`)
  // The change asks the service for the price, and the old extension doesn't know that address yet.
  for (const [build, price, status] of [['old', "'5 euros'", 200], ['new', "await ask('/price')", 500]]) {
    await writeFile(join(app.path, `${build}/server.mjs`), `import { createServer } from 'node:http'
const [port, host] = process.argv.slice(2)
const ask = async path => (await fetch('http://' + host + ':' + process.env.HOOK_PORT + path)).text()
let price = 'Not known yet'
createServer(async ({ url }, reply) => {
  reply.writeHead(url === '/report' ? ${status} : 200, { 'Content-Type': 'text/html' })
  reply.end('<h1>Desk</h1><p role="status">' + price + '</p>')
  if (url === '/print') price = ${price}
}).listen(port, '127.0.0.1', async () => {
  console.log('Listening on ' + port)
  for (;;) await ask('/jobs')
})`)
  }
  const example = (id: string, steps: object[], reading: object, equals: unknown, ...other: object[]) => ({
    expectation: { ...sample.expectation, id },
    recording: { ...sample.recording, expectation: id, steps, readings: { shown: { as: 'visitor', ...reading } }, checks: [{ id: id + '-check', reading: 'shown', equals }, ...other] },
  })
  const open = (path: string) => ({ as: 'visitor', do: 'open', path })
  const invite = { as: 'visitor', do: 'webhooks invite', with: { name: 'Robin', role: 'member', password: 'member' }, deciding: true }
  const { recording } = example('release', [open('/'), { ...open('/print'), deciding: true }], { path: '/', role: 'status' }, '5 euros')
  const { code, folder, output, progress } = await app.check('change', recording, [
    example('report', [{ as: 'visitor', do: 'webhooks job' }, open('/report')], { role: 'heading' }, 'Desk'),
    example('invite', [invite], { read: 'webhooks people' }, [['Robin', 'member', '[private]', 'role=member password=[private]']],
      { id: 'note', reading: 'shown', says: 'role=member' }),
  ])
  expect(code, output + progress).toBe(1)
  expect(output).toContain('The app has waited for webhooks since step 2. It got GET /price and gave no answer.')
  expect((await loadRun(folder)).cases, output).toMatchObject([
    { check: 'release-check', answer: 'could not check' },
    { answer: 'broken', failed: 2, title: '/report answered with status 500' },
    { check: 'invite-check', answer: 'works' },
    { check: 'note', answer: 'works' },
  ])
  expect(output + progress + await readFile(join(folder, 'events.jsonl'), 'utf8')).not.toContain('password=member')
})

test('a mistake in an extension that only one case needs leaves the other cases alone', { timeout: 120_000 }, async () => {
  await using app = await desk(webhook)
  await writeFile(join(app.path, 'old/.vostride/extensions/stock.ts'), `export default api => {
  api.registerReading('left', { description: 'How many are left' })
}`)
  const recording = {
    ...sample.recording, expectation: 'stock', readings: { left: { as: 'visitor', read: 'stock left' } },
    checks: [{ id: 'four', reading: 'left', equals: '4' }],
  }
  const stock = { expectation: { ...sample.expectation, id: 'stock' }, recording }
  const { code, folder, output, progress } = await app.check('change', sample.recording, [stock])
  expect(code, output + progress).toBe(2)
  expect(output.match(/Cannot load the extension “stock” of the old build. The reading “left” needs a function called execute \(stock\.ts:2\)/g), output).toHaveLength(1)
  expect((await loadRun(folder)).cases).toMatchObject([{ check: 'once', answer: 'works' }, { check: 'four', answer: 'could not check' }])
})

test.each([
  ['is missing', undefined, 'Put webhooks.ts in .vostride/extensions/.'],
  ['has a mistake', "import './stamp'\nexport default api => {}", 'Could not resolve "./stamp" (webhooks.ts:1)'],
  ['waits for an event that does not exist', "export default api => {\n  api.on('test_begin', () => {})\n}", 'There is no event “test_begin”, only test_start and run_end (webhooks.ts:2)'],
  ['lacks a setting', "export default api => api.registerSetting('path', 'Where the app sends its notices')", 'Give “path” a value in .vostride/settings.json'],
])('nothing begins if the extension that the app needs %s', async (_, source, why) => {
  await using app = await desk(source)
  const { code, folder, output, progress } = await app.check()
  expect(code, output + progress).toBe(3)
  expect(output).toBe('')
  expect(progress).toContain(`Cannot load the extension “webhooks” of the old build. ${why}`)
  expect(existsSync(folder)).toBe(false)
})

test('a case with a command cannot be checked yet, and the next one tries another step of an extension in its control', { timeout: 120_000 }, async () => {
  await using app = await desk(`import { createServer } from 'node:http'
export default api => {
  const calls = []
  api.on('test_start', ({ port }) => createServer((_, reply) => {
    calls.push('call')
    reply.end()
  }).listen(port))
  api.registerReading('calls', { description: 'Notices sent', execute: () => calls })
  api.registerStep('send', {
    description: 'Send an empty form', parameters: { path: 'Address on the desk' },
    execute: async ({ path }, { app }) => { await fetch(app.url + path, { method: 'POST' }) },
  })
}`)
  const release = { ...sample.recording, steps: [{ do: 'run', command: 'node tasks/release.mjs', deciding: true }] }
  const send = (path: string) => ({ as: 'visitor', do: 'webhooks send', with: { path } })
  const draft = {
    expectation: { ...sample.expectation, id: 'draft' },
    recording: {
      ...sample.recording, expectation: 'draft', steps: [send('/drafts')], checks: [{ id: 'none', reading: 'sent', equals: [] }],
      control: { number: 1, step: send('/issues') },
    },
  }
  const { code, folder, output, progress } = await app.check('change', release, [draft])
  expect(code, output + progress).toBe(2)
  expect(output).toContain('Missing    This version can’t run a command yet.')
  const { cases, attempts } = await loadRun(folder)
  expect(cases).toMatchObject([
    { check: 'once', answer: 'could not check', reason: 'no way to try it' },
    { check: 'none', answer: 'works', control: 'with another step' },
  ])
  expect(attempts.flatMap(t => t.check === 'once' ? t.steps : [])).toEqual([])
})

test('an image that Docker cannot get is named before anything begins, even if only a case needs it', async () => {
  await using app = await desk(webhook)
  const { code, folder, output, progress } = await app.check('offline')
  expect(code, output + progress).toBe(3)
  expect(progress).toContain('No route to the registry')
  expect(existsSync(folder)).toBe(false)
})

test.each([
  ['never listens', '() => {}', 'Nothing is listening'],
  ['listens only on the wrong address', "({ port }) => createServer().listen(port, '127.0.0.1')", 'Nothing is listening'],
  ['throws during startup', "() => { throw new Error('Missing subscriber') }", 'Missing subscriber'],
  ['exits during startup', '() => process.exit(9)', 'exit code 9'],
])('a service that %s stops both builds with its source line', async (_, handler, why) => {
  await using app = await desk(`import { createServer } from 'node:http'
export default api => api.on('test_start', ${handler})`)
  const { code, folder, output, progress } = await app.check()
  expect(code, output + progress).toBe(2)
  expect(output).toContain('The extension “webhooks” failed.')
  expect(output).toContain(why)
  expect(output.match(/webhooks\.ts:2/g)).toHaveLength(1)
  expect((await loadRun(folder)).probes?.map(probe => probe.stop?.cause)).toEqual(['extension', 'extension'])
})

test('a service that fails while saving its files leaves no starting data', async () => {
  await using app = await desk(`import { createServer } from 'node:http'
import { writeFileSync } from 'node:fs'
export default api => api.on('test_start', ({ folder, port }) => {
  writeFileSync(folder + '/outbox', 'ready')
  process.on('exit', () => { console.error('Could not save the outbox'); process.exitCode = 8 })
  createServer().listen(port)
})`)
  const { code, folder, output, progress } = await app.check()
  expect(code, output + progress).toBe(2)
  expect(output).toContain('The extension “webhooks” failed.')
  expect(output.split('Could not save the outbox')).toHaveLength(2)
  expect(existsSync(join(folder, 'seeds'))).toBe(false)
})

test('a service that never finishes starting stops the check after ten seconds', async () => {
  await using app = await desk("export default api => api.on('test_start', () => new Promise(() => {}))")
  const { code, folder, output, progress } = await app.check()
  expect(code, output + progress).toBe(2)
  expect(output).toContain('The extension “webhooks” failed. It did not answer within 10 seconds')
  expect((await loadRun(folder)).probes?.map(probe => probe.stop?.cause)).toEqual(['extension', 'extension'])
})

test.each(['interrupt', 'creating'] as const)('two interrupts remove the holder, extensions and apps even during the first starts (%s)', async mode => {
  await using app = await desk("export default api => api.on('test_start', () => new Promise(() => {}))")
  const { code, output, progress } = await app.check(mode)
  expect(code, output + progress).toBe(2)
  expect(output).toContain('stopped')
})

test('cleanup finds the extensions and holders of a killed check', async () => {
  await using app = await desk("export default api => api.on('test_start', () => new Promise(() => {}))")
  expect((await app.check('killed')).code).toBeNull()
})

test('an oversized reading cannot lose a failure proved with another extension', { timeout: 120_000 }, async () => {
  await using app = await desk(webhook, 'sent twice', `export default api => api.registerReading('size', {
    description: 'How large is the notice?', execute: () => 'a'.repeat(100_000_000)
  })`)
  const meter = {
    expectation: { ...sample.expectation, id: 'meter' },
    recording: {
      ...sample.recording, expectation: 'meter', readings: { size: { as: 'visitor', read: 'meter size' } },
      checks: [{ id: 'length', reading: 'size', equals: '100' }],
    },
  }
  const { code, folder, output, progress } = await app.check('change', sample.recording, [meter])
  expect(code, output + progress).toBe(1)
  expect(output).toContain('Extra      ' + JSON.stringify(row))
  expect(output.match(/The extension “meter” failed\. A message is larger than 8 MB\./g)).toHaveLength(1)
  const saved = await loadRun(folder)
  expect(saved.cases).toMatchObject([{ answer: 'broken' }, { answer: 'could not check' }])
  expect(output.trimEnd()).toBe(render(saved).trimEnd())
})
