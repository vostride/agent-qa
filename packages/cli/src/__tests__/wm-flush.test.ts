// The run-end flush masks every value with the declared mask, disposes the store, never throws.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdir, readdir, rm, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SecretRedactor, SecretStore } from '@vostride/agent-qa-runner'
import { flushWorkingMemory } from '../wm-flush.js'

const TMP_DIR = join(tmpdir(), 'agent-qa-wm-flush-test-' + process.pid)

interface Entry { key: string; value: string; kind: string; provenance: string }

function fakeStore(entries: Entry[]) {
  let disposed = false
  return {
    entries: () => entries,
    dispose: () => { disposed = true },
    get disposed() { return disposed },
  }
}

beforeEach(async () => {
  await mkdir(TMP_DIR, { recursive: true })
})
afterEach(async () => {
  await rm(TMP_DIR, { recursive: true, force: true })
})

describe('flushWorkingMemory — happy path', () => {
  it('writes a JSON artifact with masked values + kind/provenance, then disposes the store', async () => {
    const store = fakeStore([
      { key: 'otp', value: '4821', kind: 'extracted-value', provenance: 'observation' },
      { key: 'file', value: 'report.pdf', kind: 'filename', provenance: 'observation' },
    ])
    const result = await flushWorkingMemory(store, { artifactsDir: TMP_DIR, mask: (v: string) => `MASKED(${v})` })

    const written = JSON.parse(await readFile(result.path, 'utf8')) as { entries: Entry[] }
    expect(written.entries).toHaveLength(2)
    const otp = written.entries.find((e) => e.key === 'otp')
    expect(otp?.value).toBe('MASKED(4821)') // masked, never verbatim
    expect(otp?.kind).toBe('extracted-value')
    expect(otp?.provenance).toBe('observation')
    expect(store.disposed).toBe(true)
    expect(result.entriesWritten).toBe(2)
  })
})

describe('working-memory flush masking', () => {
  it('the working-memory flush masks a declared value and keeps the rest', async () => {
    const redactor = new SecretRedactor(SecretStore.fromEnvContent('PW_KEY=Hunter-42-zz'))
    const store = fakeStore([
      { key: 'password', value: 'Hunter-42-zz', kind: 'extracted-value', provenance: 'observation' },
      { key: 'card', value: '4242 4242 4242 4242', kind: 'extracted-value', provenance: 'observation' },
    ])
    const result = await flushWorkingMemory(store, {
      artifactsDir: TMP_DIR,
      mask: (v: string) => redactor.redactString(v),
    })

    const raw = await readFile(result.path, 'utf8')
    const written = JSON.parse(raw) as { entries: Entry[] }
    expect(written.entries.find((e) => e.key === 'password')?.value).toBe('[secret:PW_KEY]')
    expect(written.entries.find((e) => e.key === 'card')?.value).toBe('4242 4242 4242 4242')
    expect(raw).not.toContain('Hunter-42-zz')
    expect('blocked' in result).toBe(false)
  })
})

describe('flushWorkingMemory — never throws', () => {
  it('resolves best-effort with the artifact when the mask throws, writing no raw value', async () => {
    const store = fakeStore([{ key: 'otp', value: '4821', kind: 'extracted-value', provenance: 'toolResult' }])
    const result = await flushWorkingMemory(store, {
      artifactsDir: TMP_DIR,
      mask: () => { throw new Error('mask failed') },
    })

    expect(result.entriesWritten).toBe(1)
    const written = JSON.parse(await readFile(result.path, 'utf8')) as { entries: Entry[] }
    expect(written.entries[0]?.value).toBe('[mask-error]')
    expect(store.disposed).toBe(true)
  })
})

describe('working-memory flush of one attempt', () => {
  const flushedFiles = async (): Promise<string[]> =>
    (await readdir(TMP_DIR)).filter((file) => file.startsWith('working-memory-flush-')).sort()

  it('names the file after the attempt as a person reads it and records the attempt in the content', async () => {
    const store = fakeStore([{ key: 'otp', value: '4821', kind: 'extracted-value', provenance: 'observation' }])
    const result = await flushWorkingMemory(store, { artifactsDir: TMP_DIR, attempt: 1 })

    expect(result.path.split('/').pop()).toMatch(/^working-memory-flush-attempt-2-\S+\.json$/u)
    const written = JSON.parse(await readFile(result.path, 'utf8')) as { attempt?: number; entryCount: number }
    expect(written.attempt).toBe(1)
    expect(written.entryCount).toBe(1)
  })

  it('names the file without an attempt and writes no attempt key when it is given none', async () => {
    const store = fakeStore([{ key: 'otp', value: '4821', kind: 'extracted-value', provenance: 'observation' }])
    const result = await flushWorkingMemory(store, { artifactsDir: TMP_DIR })

    expect(result.path.split('/').pop()).toMatch(/^working-memory-flush-\d{4}-\S+\.json$/u)
    const written = JSON.parse(await readFile(result.path, 'utf8')) as Record<string, unknown>
    expect('attempt' in written).toBe(false)
  })

  it('keeps the store of an ended attempt when told not to dispose it', async () => {
    const store = fakeStore([{ key: 'otp', value: '4821', kind: 'extracted-value', provenance: 'observation' }])
    await flushWorkingMemory(store, { artifactsDir: TMP_DIR, attempt: 0, dispose: false })

    expect(store.disposed).toBe(false)
    expect(store.entries()).toHaveLength(1)
  })

  it('leaves one file per attempt, the first holding what the first attempt remembered, masked', async () => {
    const entries: Entry[] = [{ key: 'coupon', value: 'SAVE-10', kind: 'code', provenance: 'observation' }]
    const store = { entries: () => entries, dispose: () => { entries.length = 0 } }
    const mask = (value: string) => value.replace('SAVE-10', '[secret:COUPON]')

    await flushWorkingMemory(store, { artifactsDir: TMP_DIR, mask, attempt: 0, dispose: false })
    store.dispose()
    entries.push({ key: 'basket', value: '3 items', kind: 'code', provenance: 'observation' })
    await flushWorkingMemory(store, { artifactsDir: TMP_DIR, mask, attempt: 1 })

    const files = await flushedFiles()
    expect(files.map((file) => /attempt-(\d+)-/u.exec(file)?.[1])).toEqual(['1', '2'])
    const contents = await Promise.all(
      files.map(async (file) => JSON.parse(await readFile(join(TMP_DIR, file), 'utf8')) as { entries: Entry[] }),
    )
    expect(contents.map((each) => each.entries.map((entry) => `${entry.key}=${entry.value}`))).toEqual([
      ['coupon=[secret:COUPON]'],
      ['basket=3 items'],
    ])
  })

  it('resolves with no path and leaves the exit code untouched when the write of an attempt fails', async () => {
    const blocked = join(TMP_DIR, 'not-a-directory')
    await writeFile(blocked, 'a file where the directory should be')
    const store = fakeStore([{ key: 'otp', value: '4821', kind: 'extracted-value', provenance: 'observation' }])
    const before = process.exitCode

    const result = await flushWorkingMemory(store, { artifactsDir: blocked, attempt: 0, dispose: false })

    expect(result).toEqual({ path: '', entriesWritten: 1 })
    expect(process.exitCode).toBe(before)
    expect(store.disposed).toBe(false)
  })
})
