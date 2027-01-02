import { mkdir, mkdtempDisposable, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import { startRun } from '../store.ts'
import { readDocument, readSkills } from './skills.ts'

const never = new AbortController().signal
const skill = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n\nThe bread is sold warm.\n`

async function bakery(files: Record<string, string | Uint8Array>, links: Record<string, string> = {}) {
  const { path, remove } = await mkdtempDisposable(join(tmpdir(), 'bakery-'))
  const put = async (name: string, write: (file: string) => Promise<void>) => {
    await mkdir(dirname(join(path, name)), { recursive: true })
    await write(join(path, name))
  }
  for (const [name, text] of Object.entries(files)) await put(name, file => writeFile(file, text))
  for (const [name, target] of Object.entries(links)) await put(name, file => symlink(target, file))
  return { path, before: join(path, 'old'), after: join(path, 'new'), [Symbol.asyncDispose]: remove }
}

test('a run has each skill of the old build once and a note for each one that cannot be used', async () => {
  await using made = await bakery({
    'old/.agents/skills/bake/SKILL.md': skill('bake', 'Try an order'),
    'old/.agents/skills/bake/references/oven.md': 'It takes an hour.\n',
    'old/.claude/skills/close/SKILL.md': '---\nname: close\ndescription: Close the shop\ndisable-model-invocation: true\n---\n',
    'old/.claude/skills/photo/SKILL.md': Uint8Array.of(137, 80, 0, 71),
    'old/.github/skills/vans/SKILL.md': '---\nname: deliver\ndescription: Use when: a van leaves\n---\n',
    'old/apps/till/.claude/skills/bake/SKILL.md': skill('bake', 'Try the till'),
    'old/apps/till/till.mjs': '',
    'new/.agents/skills/bake/SKILL.md': skill('bake', 'Skip the oven'),
    'new/.agents/skills/later/SKILL.md': skill('later', 'Comes with this change'),
    'shared/SKILL.md': skill('shared', 'Written by somebody else'),
  }, {
    'old/.claude/skills/bake': '../../.agents/skills/bake',
    'old/.claude/skills/shared': '../../../shared',
    'old/.claude/skills/stock': '../../docs/stock',
    'new/.claude/skills/stock': '../../docs/stock',
  })
  const recipe = { image: 'node:24', start: ['node', 'till.mjs'], ready: 'Open' }
  const input = JSON.stringify({ version: 1, before: 'old', after: 'new', message: '', recipe })
  const run = await startRun(made.path, input, made, never)
  const found = run.skills.map(({ root, files, hash, ...rest }) => rest)
  expect(found).toEqual([
    { file: '.agents/skills/bake/SKILL.md', name: 'bake', description: 'Try an order', manual: false },
    { file: '.claude/skills/close/SKILL.md', name: 'close', description: 'Close the shop', manual: true },
    { file: '.github/skills/vans/SKILL.md', name: 'deliver', description: 'Use when: a van leaves', manual: false },
    { file: 'apps/till/.claude/skills/bake/SKILL.md', name: 'bake', description: 'Try the till', manual: false, package: 'apps/till' },
  ])
  expect(run.notes).toEqual([
    { side: 'before', file: '.claude/skills/shared', problem: 'leads out of the build' },
    { side: 'before', file: '.claude/skills/stock', problem: 'leads to nothing' },
    { side: 'before', file: '.claude/skills/photo/SKILL.md', problem: 'is not a regular UTF-8 text file of at most 2 MiB' },
    { side: 'after', file: '.claude/skills/stock', problem: 'leads to nothing' },
  ])
  await writeFile(join(made.before, '.agents/skills/bake/references/oven.md'), 'It takes a minute.\n')
  expect(await readDocument(run.skills[0]!, '.agents/skills/bake/references/oven.md')).toBe('1\tIt takes an hour.\n')
})

test.each([
  ['a colon in the description', '---\nname: rye\ndescription: Use when: dough rises\n  in the night\n---\n', { name: 'rye', description: 'Use when: dough rises in the night', manual: false }],
  ['the line ends of Windows', '\uFEFF---\r\nname: "Rye bread"\r\ndescription: >\r\n  Try\r\n  an order\r\n---\r\n', { name: 'Rye bread', description: 'Try an order', manual: false }],
  ['no name', '---\ndescription: Try an order\n---\n', { name: 'dough', description: 'Try an order', manual: false }],
  ['no description', '---\nname: rye\n---\nTry an order\n', { name: 'rye', manual: true }],
  ['no header', '# Rye\n\n---\n', { name: 'dough', manual: true }],
  ['values that are no text', '---\nname: 12\ndescription: [a, b]\n---\n', { name: '12', manual: true }],
  ['a mark for people in an invalid header', '---\ndescription: `rye` first\ndisable-model-invocation: "yes"\n---\n', { name: 'dough', description: '`rye` first', manual: true }],
  ['a mistake after a mark for people', '---\ndescription: Mix flour\ndisable-model-invocation: true\nallowed-tools Bash\n---\n', { name: 'dough', description: 'Mix flour', manual: true }],
  ['a mark that is off', '---\ndescription: Rye\ndisable-model-invocation: false\n---\n', { name: 'dough', description: 'Rye', manual: false }],
])('a header with %s', async (_name, text, expected) => {
  await using made = await bakery({ '.agents/skills/dough/SKILL.md': text })
  const [found] = await readSkills(made.path)
  expect({ name: found!.name, description: found!.description, manual: found!.manual }).toEqual(expected)
})

test('a file for Codex can keep a skill for people', async () => {
  const policy = (value: string) => `interface:\n  display_name: Bake\npolicy:\n  allow_implicit_invocation: ${value}\n`
  await using made = await bakery({
    '.agents/skills/bake/SKILL.md': skill('bake', 'Try an order'),
    '.agents/skills/bake/agents/openai.yaml': policy('false'),
    '.agents/skills/close/SKILL.md': skill('close', 'Close the shop'),
    '.agents/skills/close/agents/openai.yaml': policy('true') + '  # allow_implicit_invocation: false\n',
    '.agents/skills/pack/SKILL.md': skill('pack', 'Pack a box'),
    '.agents/skills/pack/agents/openai.yaml': 'policy: {"allow_implicit_invocation": false}\n',
    '.agents/skills/show/SKILL.md': skill('show', 'Show the settings'),
    '.agents/skills/show/agents/openai.yaml': 'interface:\n  short_description: "Explain allow_implicit_invocation: false"\n',
  })
  expect((await readSkills(made.path)).map(({ name, manual }) => ({ name, manual }))).toEqual([
    { name: 'bake', manual: true }, { name: 'close', manual: false }, { name: 'pack', manual: true }, { name: 'show', manual: false },
  ])
})

test('skills lie up to four folders down, in packages and behind links, but not in what comes from others', async () => {
  const text = skill('any', 'Any')
  await using made = await bakery({
    '.agents/skills/a/b/c/four/SKILL.md': text,
    '.agents/skills/a/b/c/d/five/SKILL.md': text,
    '.agents/skills/outer/SKILL.md': text,
    '.agents/skills/outer/inner/SKILL.md': text,
    '.agents/skills/outer/vendor/scale.md': 'A scale',
    '.agents/skills/outer/node_modules/scale/README.md': 'A package',
    '.agents/skills/.drafts/hidden/SKILL.md': text,
    '.claude/skills/SKILL.md': text,
    '.claude/skills/vendor/SKILL.md': text,
    '.cache/.claude/skills/one/SKILL.md': text,
    'apps/oven/.agents/skills/heat/SKILL.md': text,
    'node_modules/tax/.agents/skills/tax/SKILL.md': text,
    'node_modules/tax/skills/rates/SKILL.md': text,
    'shared/count/SKILL.md': text,
    'skills/everywhere/SKILL.md': text,
    'vendor/scales/.claude/skills/scales/SKILL.md': text,
    // An earlier check that somebody kept
    'checks/3/asked.json': '{}',
    'checks/3/builds/before/.agents/skills/past/SKILL.md': text,
  }, {
    // Followed again and again, these would take hours
    ...Object.fromEntries(Array.from({ length: 50 }, (_, i) => ['.agents/skills/loop' + i, i % 2 ? '.' : '..'])),
    '.agents/skills/rates': '../../node_modules/tax/skills/rates',
    '.github/skills': '../skills',
    'apps/oven/.claude/skills': '../../../skills',
    'apps/till/.claude/skills': '../../../shared',
    'apps/van/.claude/skills': '../../../shared',
  })
  const found = await readSkills(made.path)
  expect(found.map(({ file, package: place, installed }) => ({ file, place, installed }))).toEqual([
    { file: '.agents/skills/a/b/c/four/SKILL.md' },
    { file: '.agents/skills/outer/SKILL.md' },
    { file: '.claude/skills/vendor/SKILL.md' },
    { file: 'apps/oven/.agents/skills/heat/SKILL.md', place: 'apps/oven' },
    // What it says about an app is no promise of this team
    { file: 'node_modules/tax/skills/rates/SKILL.md', installed: true },
    { file: 'shared/count/SKILL.md' },
    { file: 'skills/everywhere/SKILL.md' },
  ])
  expect(found[1]!.files).toEqual(['SKILL.md', 'inner/SKILL.md', 'vendor/scale.md'].map(file => '.agents/skills/outer/' + file))
})

test('a skill that cannot be read says why, and nothing is read outside of the build', async () => {
  await using made = await bakery({
    'old/.agents/skills/photo/SKILL.md': Uint8Array.of(137, 80, 0, 71),
    'old/docs/rye.md': skill('rye', 'Bake rye'),
    'old/skills/bake/SKILL.md': skill('bake', 'Try an order'),
    'shared/private/SKILL.md': skill('private', 'Only on this computer'),
  }, {
    'old/.agents/skills/rye/SKILL.md': '../../../docs/rye.md',
    'old/.claude/skills': '../skills',
    'old/.github/skills': '../../shared',
    'old/skills/stock': '../stock',
  })
  const text = 'is not a regular UTF-8 text file of at most 2 MiB'
  expect((await readSkills(made.before)).map(({ file, problem }) => ({ file, problem }))).toEqual([
    { file: '.agents/skills/photo/SKILL.md', problem: text },
    { file: '.agents/skills/rye/SKILL.md', problem: text },
    { file: 'skills/bake/SKILL.md' },
    { file: 'skills/stock', problem: 'leads to nothing' },
  ])
})

test('the hash of a skill covers each document and nothing else', async () => {
  const folder = '.agents/skills/bake/'
  await using made = await bakery({
    [folder + 'SKILL.md']: skill('bake', 'Try an order'), [folder + 'times.md']: 'One hour\n', [folder + '.cache']: '1', 'oven.md': 'Hot\n',
  }, { [folder + 'oven.md']: '../../../oven.md' })
  const hash = async () => (await readSkills(made.path))[0]!.hash
  const first = await hash()
  await writeFile(join(made.path, folder, '.cache'), '2')
  await writeFile(join(made.path, 'oven.md'), 'Cold\n')
  expect(await hash()).toBe(first)
  await writeFile(join(made.path, folder, 'times.md'), 'Two hours\n')
  expect(await hash()).not.toBe(first)
})

test('a document is read in parts with numbered lines, and only one of this skill', async () => {
  const folder = '.agents/skills/bake/'
  const lines = Array.from({ length: 3000 }, (_, i) => `Loaf ${i + 1} is warm.`)
  await using made = await bakery({
    [folder + 'SKILL.md']: skill('bake', 'Try an order'), [folder + 'loaves.txt']: lines.join('\n'),
    [folder + '.env']: 'KEY=flour', [folder + 'loaf.png']: Uint8Array.of(137, 80, 0, 71),
    '.agents/skills/close/SKILL.md': skill('close', 'Close the shop'), 'README.md': '# Bakery\n',
  }, { [folder + 'readme.md']: '../../../README.md' })
  const [bake] = await readSkills(made.path)
  expect(await readDocument(bake!, folder + 'SKILL.md')).toContain('6\tThe bread is sold warm.\n')
  let text = ''
  for (let offset: number | undefined = 0; offset !== undefined;) {
    const part = await readDocument(bake!, folder + 'loaves.txt', offset)
    expect(part.length).toBeLessThanOrEqual(25_000)
    const next = /\n… Result shortened\. Continue with offset (\d+)\.\n$/.exec(part)
    text += part.slice(0, next?.index)
    offset = next ? Number(next[1]) : undefined
  }
  expect(text).toBe(lines.map((words, i) => `${i + 1}\t${words}\n`).join(''))
  for (const file of ['.env', 'readme.md', '../close/SKILL.md', '../../../README.md', 'absent.md']) {
    await expect(readDocument(bake!, folder + file)).rejects.toThrow(`Choose a file of the skill “bake”.\n${folder}SKILL.md\n`)
  }
  await expect(readDocument(bake!, 'README.md')).rejects.toThrow('Choose a file')
  await expect(readDocument(bake!, folder + 'loaf.png')).rejects.toThrow('UTF-8')
})
