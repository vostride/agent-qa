import { isDeepStrictEqual } from 'node:util'
import { Expectation, Proposal, Source } from '@vostride/protocol/cases'
import { Gap, Run, type Exclusion, type PlayedStep, type Quotation, type SavedExpectation, type SavedSource } from '@vostride/protocol/facts'
import { literal } from './plain.ts'
import { codeHunks } from './sources/diff.ts'
import { contents, documentation, packageReadme, snapshots } from './sources/files.ts'
import { around, contextOnly, quoted, sentences } from './sources/quotes.ts'
import type { Skill } from './sources/skills.ts'

type Origin = Parameters<typeof snapshots>[0] & {
  request?: string; messages: Readonly<NonNullable<Run['messages']>>; skills?: readonly (Skill & { offered?: true })[]
}
type Basis = 'idea' | 'skill' | 'existing' | 'current'
const document = /\.(?:md|markdown|txt|rst)$/i

// Indexed by the runner's look or reading ID. A visible label alone does not prove
// that the person could perform the action in the original build.
export type Page = { as: string; run?: string } & (
  { build: 'before' | 'after'; text: string; shown?: string; action?: PlayedStep } | { build: 'before'; action: PlayedStep }
)
export type Observations = ReadonlyMap<string, Page>
type Verified = { source: Quotation; basis: Basis }
type Reader = { observations?: Observations; as?: string; part?: boolean; hand?: boolean }

const inline = new Set(['text', 'strong', 'emphasis', 'code', 'link', 'mark', 'time', 'subscript', 'superscript'])

// The tree quotes names and leaf text as JSON. A condition in a link or in
// bold is still part of the sentence. Keep headings and controls separate.
export function pageText(tree: string) {
  const words: string[] = []
  let phrase = ''
  let depth = Infinity
  let link = Infinity
  let paragraph = -1
  for (const line of tree.split('\n')) {
    if (line.startsWith('path ')) continue
    if (line.startsWith('not loaded ') || line.startsWith('script error ')) break
    const node = line.trimStart()
    const indent = line.length - node.length
    if (indent > link) continue // The link name already includes its children.
    const role = node.split(' ', 1)[0]!
    const prose = inline.has(role)
    if (role === 'paragraph') paragraph = indent
    else if (indent <= paragraph) paragraph = -1
    const separateLinks = role === 'link' && indent === link && paragraph < 0
    if (!prose || indent < depth || separateLinks) {
      if (phrase) words.push(phrase)
      phrase = ''
      depth = prose ? indent : Infinity
    }
    link = Infinity
    for (const token of line.matchAll(/"(?:\\.|[^"\\])*"/g)) {
      if (line[token.index - 1] !== ' ') continue
      const value: string = JSON.parse(token[0])
      if (!prose) words.push(value)
      else {
        if (role === 'link') link = indent
        if (phrase && !/^[.,!?:;…\p{Pe}\p{Pf}]/u.test(value)) phrase += ' '
        phrase += value
      }
    }
  }
  if (phrase) words.push(phrase)
  return words.join('\n\n')
}

function observed(page: Page, source: Source, part?: boolean) {
  if ('text' in page) {
    const words = quoted(page.text, source, { part })
    if (words && (page.shown === undefined || quoted(page.shown, source, { part }))) return words
  }
  if (!page.action) return
  const { step, result } = page.action
  if (page.build === 'before' && result.outcome === 'done' && step && 'name' in step &&
      step.as === page.as && step.name === source.words) return [step.name]
}

export async function sources(input: Origin) {
  const { request, signal } = input
  const messages = Run.shape.messages.unwrap().parse(input.messages)
  const original = messages[0]
  const latest = messages.at(-1)
  if (!original || original.from !== 'message' || !latest || messages.slice(1).some(m => m.from !== 'fix')) {
    throw new Error('Give the original change followed by its fixes, including empty messages.')
  }
  const runs = { before: original.run, after: latest.run }
  const { select, initial, ...tools } = await snapshots(input)
  // A selected skill can be in a hidden folder. Give the ordinary file tools no extra access.
  const skills = new Map(input.skills?.flatMap(skill => skill.files.map(file => [file, skill] as const)))

  let known: Promise<Set<string>> | undefined
  async function oldSentences() {
    const old = select('before')
    let all = new Set<string>()
    for (const name of old.names) {
      if (documentation(name) && !skills.has(name)) all = all.union(sentences((await old.read(name)).text ?? ''))
    }
    return all
  }

  const verify = async (input: Source, { observations, as, part, hand }: Reader = {}): Promise<Verified> => {
    signal.throwIfAborted()
    const source = Source.parse(input)
    const { from } = source
    function verified(run: string, said: string[], basis: Basis): Verified {
      return { source: { ...source, run }, basis: contextOnly(said) ? 'idea' : basis }
    }

    if (from === 'page') {
      const page = observations?.get(source.observation)
      if (!page || page.build !== source.build || (as && page.as !== as)) {
        throw new Error('Use an observation from this person on the quoted build.')
      }
      const said = observed(page, source, part)
      if (!said) throw new Error('Quote a complete sentence on that page or the observed action exactly.')
      return verified(page.run ?? latest.run, said, 'existing')
    }

    if ('file' in source) {
      const { file } = source
      const tree = select(source.from)
      const skill = skills.get(file)
      if (skill?.installed || packageReadme(file)) {
        throw new Error('An installed package cannot promise behavior for this app. Quote the project’s own words outside .vostride.')
      }
      if (skill && !hand && !skill.offered) throw new Error('Choose a file listed for this build.')
      if (skill && skill.root !== tree.root) {
        const side = skill.root === select('before').root ? 'before' : 'after'
        throw new Error(`Quote the selected version of ${file} with "from": "${side}".`)
      }
      const { text = '' } = skill ? await contents(tree.root, file, signal) : await tree.read(file)
      const prose = skill ? document.test(file) : documentation(file)
      const said = quoted(text, source, { format: prose ? 'document' : 'code', part })
      if (!said) {
        throw new Error(`Check ${from} ${source.file} lines ${source.line}–${source.through}. Give the exact first and last lines, heading and complete sentence, including conditions.`)
      }
      const run = runs[source.from]
      if (!prose) return verified(run, said, 'idea')
      if (skill) return verified(run, said, hand ? 'existing' : 'skill')
      if (from === 'before') return verified(original.run, said, 'existing')
      const old = await (known ??= oldSentences())
      return verified(latest.run, said, new Set(said).isSubsetOf(old) ? 'existing' : 'current')
    }

    const texts = from === 'request' ? [{ run: original.run, words: request, from }] : messages
    for (const { run, words, from: kind } of texts.toReversed()) {
      const said = kind === from && words && quoted(words, source, { part })
      if (said) return verified(run, said, 'current')
    }
    throw new Error(`Quote the complete sentence from the ${from} exactly, including conditions. Only line wrapping may change.`)
  }

  async function paragraphs(list: SavedSource[]) {
    const found = []
    for (const source of list) {
      if (!('file' in source)) continue
      const { from, file, run } = source
      const skill = skills.get(file)
      if (!skill || skill.installed || packageReadme(file) || !document.test(file) || skill.root !== select(from).root) continue
      // A later fix may have a different text at the very same place.
      if (run && run !== runs[from]) continue
      const { text } = await contents(skill.root, file, signal)
      const context = text && around(text, source)
      if (context) found.push({ file, text: context })
    }
    return found
  }

  function isCode(source: SavedSource): source is Extract<SavedSource, { file: string }> {
    return 'file' in source && (!source.run || source.run === runs[source.from]) && !skills.has(source.file) && !document.test(source.file) &&
      !documentation(source.file) && !packageReadme(source.file) && select(source.from).names.has(source.file)
  }

  // Lines as git would mark them in the same file. Neither their indentation nor their endings count.
  async function changed(source: SavedSource) {
    if (!isCode(source)) return false
    const { from, file, line, through, words } = source
    const here = select(from)
    const other = select(from === 'before' ? 'after' : 'before')
    const { text } = await here.read(file)
    if (!text || !quoted(text, source, { format: 'code' })) return false
    if (!other.names.has(file)) {
      // When a file has gone, a new path on the other side may still hold the same passage.
      for (const name of other.names.difference(here.names)) {
        const { text } = await other.read(name)
        if (text && quoted(text, { words }, { format: 'code' })) return false
      }
      return true
    }
    const rows = (text = '') => text.split(/\r\n?|\n/).map(row => row.trim())
    const mine = rows(text)
    const theirs = rows((await other.read(file)).text)
    const passage = mine.slice(line - 1, through)
    const times = (rows: string[]) => rows.filter((_, i) => passage.every((row, j) => row === rows[i + j])).length
    for (const part of from === 'before' ? codeHunks(mine, theirs) : codeHunks(theirs, mine)) {
      const [start, end] = part[from]
      if (start >= through || end < line) continue
      // A large replacement also holds lines that stayed.
      const left = times(theirs.slice(...part[from === 'before' ? 'after' : 'before']))
      if (!left || times(mine.slice(start, end)) > left) return true
    }
    return false
  }

  return {
    ...tools,
    request,
    signal,
    verify,
    paragraphs,
    isCode,
    changed,
    async initial() {
      return { request, messages: messages.map(({ from, words }) => ({ from, words })), ...await initial() }
    },
  }
}

export type Sources = Awaited<ReturnType<typeof sources>>
type ProposalList = {
  observations?: Observations
  signal?: AbortSignal
  exclusions?: { says: string; sources: Source[]; reason: string }[]
} & (
  { writtenBy: 'hand'; entries: Expectation[]; repeated?: ReadonlyMap<string, string> } | { writtenBy: 'session'; entries: Proposal[] }
)
type Accepted = Pick<Run, 'expectations' | 'exclusions'>

function strongest(verified: Pick<SavedExpectation, 'basis'>[]): SavedExpectation['basis'] {
  return (['current', 'crash', 'loss', 'existing', 'skill', 'rule'] as const).find(basis => verified.some(v => v.basis === basis)) ?? 'idea'
}

// A quote can wrap differently.
export const words = (text: string) => text.replaceAll(/\s+/g, ' ').trim()

// Whether these promises together rest on every sentence of a quote.
export function cited(source: Source, expectations: SavedExpectation[], ids: ReadonlySet<string | undefined>) {
  const quotes = expectations.filter(e => ids.has(e.id)).flatMap(e => e.sources)
  const said = sentences(source.words)
  return said.size > 0 && said.isSubsetOf(new Set(quotes.flatMap(s => [...sentences(s.words)])))
}

// The challenge checks what the announcement applies to. Even an exact quotation
// cannot withdraw an established finding, a request or another current promise.
export async function announcement(registry: Sources, expectation: SavedExpectation, source: Source, known: boolean) {
  if (known || expectation.basis === 'current') throw new Error('This obligation cannot be withdrawn by an announcement.')
  const proof = await registry.verify(source)
  if (proof.basis !== 'current' || !['request', 'message', 'fix'].includes(source.from)) {
    throw new Error('Quote the change in the request or a message that announces it.')
  }
  return proof.source
}

// A guess holds nothing back, and neither does an old condition that was out of reach before. A new commitment
// needs an explicit gap even when the missing measurement is the only thing left.
export function unavailable(entry: SavedExpectation, why: Pick<Gap, 'reason' | 'details' | 'remedy'>): Exclusion | Gap {
  const { id: expectation, says, sources, basis, loss } = entry
  const gap = Gap.parse({ ...why, expectation, untried: [says] })
  const unreachable = gap.reason === 'no way to try it' || gap.reason === 'cannot measure'
  const prior = basis === 'existing' || basis === 'skill' || basis === 'rule'
  if (!loss && (basis === 'idea' || (prior && unreachable))) {
    return { expectation, says, sources, reason: gap.details }
  }
  return gap
}

export async function acceptPromises(registry: Sources, list: ProposalList, saved: Accepted = { expectations: [] }) {
  // A list can hold a hundred quotes. All that is wrong with it goes into one answer.
  const wrong: string[] = []
  async function check(name: string, sources: Source[], reader: Reader) {
    const verified: Verified[] = []
    for (const source of sources) {
      try {
        verified.push(await registry.verify(source, { ...reader, hand: list.writtenBy === 'hand', observations: list.observations }))
      } catch (error) {
        registry.signal.throwIfAborted()
        wrong.push(literal(`${name}, “${source.words}”: ${(error as Error).message}`))
      }
    }
    if (verified.length === sources.length) return { sources: verified.map(v => v.source), basis: strongest(verified) }
  }

  const entries: SavedExpectation[] = []
  const omitted: Exclusion[] = []
  const names = new Set<string>()
  for (const input of list.entries) {
    const entry: Expectation & Partial<Proposal> = list.writtenBy === 'hand' ? Expectation.parse(input) : Proposal.parse(input)
    if (names.has(entry.id)) throw new Error(`Duplicate expectation “${entry.id}”. Give each entry a different ID.`)
    names.add(entry.id)
    // A repeated case may still cite a page observed several runs ago.
    const repeated = list.writtenBy === 'hand' && saved.expectations.find(e => e.id === list.repeated?.get(entry.id))
    const supplied = repeated
      ? entry.sources.filter(s => !repeated.sources.some(({ run, ...original }) => isDeepStrictEqual(s, original)))
      : entry.sources
    const checked = await check(entry.id, supplied, { as: entry.as })
    if (checked) entries.push({ ...entry, ...checked, writtenBy: list.writtenBy })
  }
  // What the change cannot reach can be a part of a sentence, and also new words about code or tests.
  for (const { says, reason, sources } of list.exclusions ?? []) {
    if (!says.trim() || !reason.trim()) throw new Error('Name what was left out and why.')
    const checked = await check(says, sources, { part: true })
    if (checked) omitted.push({ says, reason, sources: checked.sources })
  }
  if (list.writtenBy === 'hand' && wrong.length) throw new Error(wrong.join('\n'))

  // A search or another reader can add evidence while files are being checked.
  // Assign IDs and merge against the live list without yielding.
  registry.signal.throwIfAborted()
  list.signal?.throwIfAborted()
  const { expectations } = saved
  const exclusions = saved.exclusions ??= []
  const ids = new Map<string, string>()
  const used = new Set(expectations.map(e => e.id))
  let number = 0
  for (const entry of entries) {
    const matches = expectations.filter(e => list.writtenBy === 'hand'
      ? e.id === list.repeated?.get(entry.id)
      : e.as === entry.as && e.surface === entry.surface && e.setup === entry.setup && e.action === entry.action && e.says === entry.says)
    // Masking can make two handwritten cases read alike. Use the offered ID only to distinguish matching entries.
    const earlier = matches.find(e => e.id === entry.id) ?? matches[0]
    if (earlier) {
      const basis = strongest([earlier, entry])
      const evidence = new Map([...earlier.sources, ...entry.sources].map(s => [JSON.stringify(s), s]))
      expectations[expectations.indexOf(earlier)] = { ...entry, ...earlier, basis, sources: evidence.values().toArray() }
      ids.set(entry.id, earlier.id)
    } else {
      let id = 'e' + ++number
      while (used.has(id)) id = 'e' + ++number
      used.add(id)
      ids.set(entry.id, id)
      expectations.push({ ...entry, id })
    }
  }
  for (const item of omitted) if (!exclusions.some(e => isDeepStrictEqual(e, item))) exclusions.push(item)
  if (list.writtenBy === 'session' && registry.request?.trim() &&
      ![...expectations, ...exclusions].some(e => e.sources.some(s => s.from === 'request'))) {
    wrong.push('Include the request in the list. A message cannot defer part of what was asked for.')
  }
  return { ids, expectations, exclusions, wrong }
}
