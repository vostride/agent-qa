import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Source } from '@vostride/protocol/cases'
import { Event } from '@vostride/protocol/facts'
import { beforeAll, describe, expect, test, vi } from 'vitest'
import {
  allJars, type Call, check, closed, count, counted, kept, list, missing, pantry, promise, promises, stock, wholeStock, wrongCount,
} from '../../../tests/pantry.ts'

describe.concurrent('pnpm verify with a search', () => {
  // Each replacement starts nine containers. Three searches sharing a busy Docker host can exceed a minute.
  beforeAll(() => vi.setConfig({ maxConcurrency: 2 }))

  test('a supplied case runs on both builds before the search can find a different failure', async () => {
    await using app = await pantry({}, { stock: 'closed' })
    const atSearch = join(app.path, 'runs/1/events.jsonl')
    const search = [list(stock), check({ expectation: 'e2', ...allJars })]
    const { run, exitCode } = await app.verify({ search, atSearch }, { cases: [{
      expectation: { version: 1, id: 'count', says: count.says, sources: count.sources },
      recording: {
        version: 1, expectation: 'count', ifBroken: wrongCount, steps: [], readings: closed,
        checks: [{ id: 'total', reading: 'closed', equals: '2 closed jars' }],
      },
    }] })
    const lines = (await readFile(atSearch + '.before', 'utf8')).trim().split('\n')
    const readings = lines.map(line => Event.parse(JSON.parse(line))).filter(e => e.kind === 'reading')
    expect(readings.map(e => e.reading.build).toSorted()).toEqual(['after', 'before'])
    expect(run.cases).toMatchObject([{ check: 'total', answer: 'works' }, { answer: 'broken' }])
    expect(exitCode).toBe(1)
  })

  test('a comment and a skill alone need the last reader too before there is nothing to check', async () => {
    await using app = await pantry({}, { note: 'All the jars' })
    for (const [build, text] of [['old', 'Look at the jars'], ['new', 'Look at all the jars']] as const) {
      const skills = join(app.path, build, '.claude/skills')
      await mkdir(join(skills, 'jars'), { recursive: true })
      await writeFile(join(skills, 'jars/SKILL.md'), text)
      await symlink('/srv/labels', join(skills, 'labels'))
    }
    await symlink('../../lids', join(app.path, 'new/.claude/skills/lids'))
    const source = { from: 'before' as const, file: 'server.mjs', line: 2, through: 2, words: '// The jars' }
    const { output, progress, exitCode, run } = await app.verify({
      search: [['promises', { entries: [], irrelevant: true, exclusions: [{ says: 'Everything', reason: 'Only a comment has changed.', sources: [source] }] }]],
    })
    expect(output).toMatch(/^NOTHING TO CHECK {2}Tidy up the queries\n/)
    expect(output).toContain('Only a comment changed.')
    expect(progress).toContain('Left out of both builds: .claude/skills/labels leads out of the build')
    expect(progress).toContain('Left out of the new build: .claude/skills/lids leads to nothing')
    expect(exitCode).toBe(0)
    expect(run).toMatchObject({ answer: 'nothing to check', lastLook: true, attempts: [], coverage: { irrelevant: true } })
  })

  test('a new pale title is a warning that changes nothing, and an old one is never listed', async () => {
    await using app = await pantry({ pale: ['/stock'] }, { pale: ['/stock', '/'] })
    const visit: Call[] = [['begin', { build: 'after' }], ['act', { steps: [{ as: 'Ida', do: 'open', path: '/stock' }] }], ['end', {}]]
    const { output, exitCode, run } = await app.verify({ search: [list(count), counted('e1'), ...visit] })
    expect(output).toMatch(/^WORKS {2}Tidy up the queries\n\nwarning +Text is too pale — “Pantry”\n/)
    expect(output).not.toContain('“Stock list”')
    expect(output).toContain('\nNot checked: how it looks\n')
    expect(run.attempts.filter(t => t.purpose === 'look').map(t => t.build)).toEqual(['after', 'before'])
    expect(exitCode).toBe(0)
  })

  test('an exploratory download can make the link too pale even when no case takes that route', async () => {
    await using app = await pantry({}, { fadeCopy: true })
    const as = 'Ida'
    const steps = [
      { as, do: 'open', path: '/copies' },
      { as, do: 'click', role: 'button', name: 'Copy', makes: { name: 'copy', key: 'Number', where: {} } },
    ]
    const readings = { jar: { as, file: '{copy}', column: 'Jar', link: 'File' } }
    const { run, output } = await app.verify({
      search: [list(count), counted('e1'), ['begin', { build: 'after' }], ['act', { steps }], ['read', { readings }], ['end', {}]],
    }, { accessibility: 'error' })
    expect(run.answer).toBe('broken')
    expect(run.errors).toHaveLength(1)
    expect(output).toContain('Text is too pale — “Download”')
    expect(run.gaps).toEqual([])
  })

  test('what nobody has promised becomes a question without a second reader', async () => {
    await using app = await pantry({}, { stock: 'closed' })
    const { output, exitCode, run } = await app.verify({
      search: [list({ ...stock, sources: [] }, count), wholeStock, counted('e2')],
    })
    expect(output).toMatch(new RegExp('^WORKS .*\\n\\nnobody said ' + missing + '\\n {12}Should this hold\\? ' + promises[0]))
    expect(run.validations ?? []).toEqual([])
    expect(exitCode).toBe(0)
  })

  test('the same case with a source for its promise is judged again and not played again', async () => {
    await using app = await pantry({}, { stock: 'closed' })
    const { output, exitCode, run } = await app.verify({
      search: [list({ ...stock, sources: [] }), wholeStock, list(stock), wholeStock],
    })
    expect(output.split('broken  ' + missing)).toHaveLength(2)
    expect(exitCode).toBe(1)
    expect(run.recordings).toHaveLength(1)
    expect(run.cases).toMatchObject([{ check: 'c1', answer: 'broken', failed: 2, tried: 2 }])
    expect(run.validations).toMatchObject([{ check: 'c1', word: 'real' }])
  })

  test('a promised speed stays open by name, and the last reader does not send it back', async () => {
    await using app = await pantry({}, { note: 'Faster' })
    const message = 'The stock list loads faster.'
    const speed = promise('speed', message, { sources: [{ from: 'message', words: message }] })
    const reason = { expectation: 'e2', reason: 'cannot measure', details: 'There is no way to measure speed.', remedy: 'Open it on both builds.' }
    const { output, exitCode, run } = await app.verify({
      search: [list(count, speed), counted('e1'), ['cannot', reason]], missed: [{ source: { from: 'message', words: message } }],
    }, { message })
    expect(output).toMatch(/^COULD NOT CHECK {2}The stock list loads faster\.\n\nopen {4}The stock list loads faster\.\n {8}Missing {4}There is no way to measure speed\.\n/)
    expect(exitCode).toBe(2)
    expect(run.gaps).toHaveLength(1)
    expect(run.coverage?.gaps).toEqual([])
  })

  test('a doubt of the second reader leaves the finding open', async () => {
    await using app = await pantry({}, { stock: 'closed' })
    const because = 'The opened jars may have moved to another page.'
    const { output, progress, exitCode } = await app.verify({
      search: [list(stock), wholeStock], word: { word: 'unsure', because, proof: undefined }, rest: [],
    })
    expect(output).toMatch(/^COULD NOT CHECK /)
    expect(output).toContain('Missing    ' + because)
    expect(progress).not.toContain('Broken so far: ' + missing)
    expect(exitCode).toBe(2)
  })

  test('a wrong check is explained, corrected and compared before it is gone', async () => {
    await using app = await pantry({}, { count: 'Closed jars: 2' })
    const { exitCode, run } = await app.verify({
      search: [list(count), counted('e1'), counted('e1', { says: '2', replaces: 'c1' })],
      word: { word: 'explained', because: 'The number is still there in other words.' },
      comparison: { answer: 'whole', why: 'Only the words around the number are gone.' },
    })
    expect(run.answer).toBe('works')
    expect(run.cases).toMatchObject([{ check: 'c2', answer: 'works' }])
    expect(run.replacements).toMatchObject([{ expectation: 'e1', check: 'c2', answer: 'whole' }])
    expect(exitCode).toBe(0)
  })

  test('when an answer gets lost, another session goes on with what is left', async () => {
    await using app = await pantry({}, { note: 'All the jars' })
    const { exitCode, run } = await app.verify({
      search: [list(stock, count), wholeStock], dropped: 'expect',
      rest: [list({ ...count, sources: [] }), counted('e2')],
    })
    expect(run.gaps).toEqual([])
    expect(run.answer).toBe('works')
    expect(run.expectations.map(e => e.id)).toEqual(['e1', 'e2'])
    expect(run.cases.map(c => c.expectation)).toEqual(['e1', 'e2'])
    expect(exitCode).toBe(0)
  })

  test('losing the last answer cannot stand in for a finished search', async () => {
    await using app = await pantry({}, { note: 'All the jars' })
    const { exitCode, run } = await app.verify({ search: [list(stock), wholeStock], dropped: 'expect' })
    expect(run).toMatchObject({ answer: 'could not check', listFinished: false, cases: [{ answer: 'works' }] })
    expect(run.gaps).toMatchObject([{ reason: 'list not finished' }])
    expect(exitCode).toBe(2)
  })

  test('another search can replace a wrong check after its explanation was lost in transit', async () => {
    await using app = await pantry({}, { count: 'Closed jars: 2' })
    const { run } = await app.verify({
      search: [list(count), counted('e1')], dropped: 'expect',
      word: { word: 'explained', because: 'The number is still there in other words.' },
      rest: [list({ ...count, sources: [] }), counted('e1', { equals: 'Closed jars: 2', replaces: 'c1' })],
      comparison: { answer: 'whole', why: 'The number is still checked.' },
    })
    expect(run.answer).toBe('works')
    expect(run.replacements).toMatchObject([{ check: 'c2', answer: 'whole' }])
  })

  test('what the last reader misses is tried, and then it looks again', async () => {
    await using app = await pantry({}, { note: 'All the jars' })
    const words = 'The start page still counts the closed jars.'
    // The new promise quotes the sentence before it, too.
    const message = 'Tidy up the queries. ' + words
    const { exitCode, run } = await app.verify({
      search: [list(stock), wholeStock], missed: [{ source: { from: 'message', words }, until: 'e2' }],
      rest: [list({ ...count, sources: [{ from: 'message', words: message }] }), counted('e2')],
    }, { message })
    expect(run).toMatchObject({ answer: 'works', coverage: { gaps: [], covered: [{ expectation: 'e1' }, { expectation: 'e2' }] } })
    expect(exitCode).toBe(0)
  })

  test('what the last reader misses can be half tried and half out of reach', async () => {
    await using app = await pantry({}, { note: 'Faster' })
    const quote = (words: string): Source => ({ from: 'message', words })
    const [counts, faster] = ['The start page still counts the closed jars.', 'The stock list loads faster.'] as const
    const message = counts + ' ' + faster
    const speed = promise('speed', faster, { sources: [quote(faster)] })
    const reason = { expectation: 'e3', reason: 'cannot measure', details: 'There is no way to measure speed.', remedy: 'Open it on both builds.' }
    const { run } = await app.verify({
      search: [list(stock), wholeStock], missed: [{ source: quote(message), until: 'e2' }],
      rest: [list({ ...count, sources: [quote(counts)] }, speed), counted('e2'), ['cannot', reason]],
    }, { message })
    expect(run).toMatchObject({ answer: 'could not check', gaps: [{ expectation: 'e3' }], coverage: { gaps: [] } })
  })

  test('what the last reader only notices on its second look is tried as well', async () => {
    await using app = await pantry({}, { note: 'All the jars' })
    const jar = promise('jar', count.says, { says: 'The page of a jar shows how many are left.', sources: [{ from: 'message', words: 'Tidy up the queries' }] })
    const { exitCode, run } = await app.verify({
      search: [list(stock), wholeStock], rest: [list(count), counted('e2')], later: [list(jar), check({
        expectation: 'e3', ifBroken: 'The number of jars is gone', steps: [],
        readings: { left: { as: 'Ida', path: '/jars/1', role: 'textbox', name: 'Left' } }, checks: [{ id: 'left', reading: 'left', equals: '3' }],
      })],
      missed: [{ source: count.sources[0]!, until: 'e2' }, { source: jar.sources[0]!, after: 'e2', until: 'e3' }],
    })
    expect(run).toMatchObject({ answer: 'works', coverage: { gaps: [], covered: [{ expectation: 'e1' }, { expectation: 'e2' }, { expectation: 'e3' }] } })
    expect(exitCode).toBe(0)
  })

  test('what the last reader misses stays open by name if nobody tries it', async () => {
    await using app = await pantry({}, { note: 'All the jars' })
    const { output, exitCode } = await app.verify({ search: [list(stock), wholeStock], missed: [{ source: count.sources[0]! }], rest: [] })
    expect(output).toMatch(/^COULD NOT CHECK /)
    expect(output).toContain('open    The search for other promises\n        Missing    Claude Code finished without an accepted promises call.\n')
    expect(output).toContain('open    ' + promises[2] + '\n        Missing    The final review found promises that were missed.\n')
    expect(output).not.toContain('No last look')
    expect(exitCode).toBe(2)
  })

  test('a later review cannot forget a missed promise when the new case checked something else', async () => {
    await using app = await pantry({}, { note: 'All the jars' })
    const { run } = await app.verify({
      search: [list(stock), wholeStock], missed: [{ source: kept.sources[0]!, until: 'e2' }], rest: [list(count), counted('e2')],
    })
    expect(run.answer).toBe('could not check')
    expect(run.coverage?.gaps).toMatchObject([kept.sources[0]!])
  })

  test('an old promise that nobody can try goes back once and is then left out by name', async () => {
    await using app = await pantry({}, { note: 'All the jars' })
    const { sources: [source] } = kept
    const cannot: Call = ['cannot', { expectation: 'e2', reason: 'no way to try it', details: 'Nobody else can sign in.', remedy: 'Try it with two people.' }]
    const { output, run } = await app.verify({
      search: [list(stock, kept), wholeStock, cannot], missed: [{ source: source! }], rest: [list({ ...kept, sources: [] }), cannot],
    })
    expect(run.answer).toBe('works')
    expect(output).toContain('Nobody else can sign in.')
  })

  test('without the last reader nothing works, however well every case has gone', async () => {
    await using app = await pantry({}, { note: 'All the jars' })
    const { output, exitCode } = await app.verify({ search: [list(stock), wholeStock], silent: true })
    expect(output).toMatch(/^COULD NOT CHECK .*\n\nopen {4}The independent final review\n {8}Missing {4}Claude Code finished without an accepted review call\.\n/)
    expect(output).toContain('works   ' + promises[0])
    expect(exitCode).toBe(2)
  })

  test('without a sign-in the report says what is missing and how to get it', async () => {
    await using app = await pantry({}, { stock: 'closed' })
    const { output, exitCode, run } = await app.verify('signed out')
    expect(output).toMatch(/^COULD NOT CHECK .*\n\nopen {4}The search for other promises, the independent final review\n {8}Missing {4}Claude Code needs a valid sign-in\./)
    expect(exitCode).toBe(2)
    expect(run.gaps).toMatchObject([{ reason: 'no model' }])
  })

  test('a browser that closes too early leaves the search open', async () => {
    await using app = await pantry({}, { stock: 'closed' })
    const { output, exitCode } = await app.verify({ search: [list(stock), wholeStock] }, {}, async child => {
      await vi.waitFor(() => expect(existsSync(join(app.path, 'runs/1'))).toBe(true), { timeout: 30_000 })
      const browser = execFileSync('pgrep', ['-P', String(child.pid), '-f', 'worker/src/main.ts'], { encoding: 'utf8' })
      process.kill(Number(browser), 'SIGKILL')
    })
    expect(output).toMatch(/^COULD NOT CHECK .*\n\nopen {4}The search for other promises, the independent final review\n {8}Missing {4}The browser closed too early\.\n/)
    expect(exitCode).toBe(2)
  })

  test('Ctrl+C after the final reader has named a missing case keeps that case open', async () => {
    await using app = await pantry({}, { note: 'All the jars' })
    const file = join(app.path, 'last-reader')
    const source = count.sources[0]!
    const { run } = await app.verify({
      search: [list(stock), wholeStock], missed: [{ source }], hangs: { when: 'review', file },
    }, {}, async child => {
      await vi.waitFor(() => expect(existsSync(file)).toBe(true), { timeout: 90_000 })
      process.kill(-child.pid!, 'SIGINT')
    })
    expect(run).toMatchObject({ answer: 'could not check', stop: 'stopped', lastLook: false, coverage: { gaps: [source] } })
  })

  test.each(['before', 'after'] as const)('Ctrl+C %s confirmation keeps the evidence and leaves nothing running', async when => {
    await using app = await pantry({}, { stock: 'closed' })
    const hangs = { when, file: join(app.path, 'second-reader') }
    let children: number[] = []
    const { exitCode, run } = await app.verify({ search: [list(stock), wholeStock], hangs }, {}, async child => {
      await vi.waitFor(() => expect(existsSync(hangs.file)).toBe(true), { timeout: 90_000 })
      // The browser worker and the two sessions are direct children, each reader with its own model.
      const pids = execFileSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' })
      children = pids.trim().split(/\s+/).map(Number)
      process.kill(-child.pid!, 'SIGINT')
      process.kill(-child.pid!, 'SIGINT')
    })
    expect(children.length).toBeGreaterThanOrEqual(3)
    for (const pid of children) expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    const answer = when === 'after' ? 'broken' : 'could not check'
    expect(run).toMatchObject({ answer, stop: 'stopped', cases: [{ answer, failed: 2, tried: 2 }] })
    expect(run.validations?.map(v => v.word) ?? []).toEqual(when === 'after' ? ['real'] : [])
    expect(exitCode).toBe(when === 'after' ? 1 : 2)
  })
})
