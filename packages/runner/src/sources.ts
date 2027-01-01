import { isDeepStrictEqual } from 'node:util'
import { Expectation, Proposal, Source } from '@vostride/protocol/cases'
import { Gap, Run, type Exclusion, type PlayedStep, type Quotation, type SavedExpectation } from '@vostride/protocol/facts'
import { documentation, snapshots } from './sources/files.ts'
import { contextOnly, quoted, sentences } from './sources/quotes.ts'

type Origin = Parameters<typeof snapshots>[0] & { request?: string; messages: Readonly<NonNullable<Run['messages']>> }
type Basis = 'idea' | 'existing' | 'current'

// Indexed by the runner's look or reading ID. A visible label alone does not prove
// that the person could perform the action in the original build.
export type Page = { as: string; run?: string } & (
  { build: 'before' | 'after'; text: string; shown?: string; action?: PlayedStep } | { build: 'before'; action: PlayedStep }
)
export type Observations = ReadonlyMap<string, Page>
type Verified = { source: Quotation; basis: Basis }
type Reader = { observations?: Observations; as?: string; part?: boolean }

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
  const { select, initial, ...tools } = await snapshots(input)

  let known: Promise<Set<string>> | undefined
  async function oldSentences() {
    const old = select('before')
    let all = new Set<string>()
    for (const name of old.names) {
      if (documentation(name)) all = all.union(sentences((await old.read(name)).text ?? ''))
    }
    return all
  }

  const verify = async (input: Source, { observations, as, part }: Reader = {}): Promise<Verified> => {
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
      const tree = select(source.from)
      const { text = '' } = await tree.read(source.file)
      const readme = documentation(source.file)
      const said = quoted(text, source, { format: readme ? 'document' : 'code', part })
      if (!said) {
        throw new Error(`Check ${from} ${source.file} lines ${source.line}–${source.through}. Give the exact first and last lines, heading and complete sentence, including conditions.`)
      }
      if (!readme) return verified(from === 'before' ? original.run : latest.run, said, 'idea')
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

  return {
    ...tools,
    request,
    signal,
    verify,
    async initial() {
      return { request, messages: messages.map(({ from, words }) => ({ from, words })), ...await initial() }
    },
  }
}

export type Sources = Awaited<ReturnType<typeof sources>>
type ProposalList = {
  observations?: Observations
  exclusions?: { says: string; sources: Source[]; reason: string }[]
} & (
  { writtenBy: 'hand'; entries: Expectation[]; repeated?: ReadonlyMap<string, string> } | { writtenBy: 'session'; entries: Proposal[] }
)
type Accepted = { expectations: SavedExpectation[]; exclusions: Exclusion[] }

function strongest(verified: Verified[]): Basis {
  if (verified.some(v => v.basis === 'current')) return 'current'
  return verified.some(v => v.basis === 'existing') ? 'existing' : 'idea'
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
  if (!loss && (basis === 'idea' || (basis === 'existing' && unreachable))) {
    return { expectation, says, sources, reason: gap.details }
  }
  return gap
}

// Validate the entire submission before publishing anything. Proposal IDs last one call.
export async function acceptPromises(registry: Sources, list: ProposalList, prior?: Accepted) {
  const expectations = prior?.expectations.slice() ?? []
  const exclusions = prior?.exclusions.slice() ?? []
  const ids = new Map<string, string>()
  const used = new Set(expectations.map(e => e.id))
  let number = 0

  // A list can hold a hundred quotes. All that is wrong with it goes into one answer.
  const wrong: string[] = []
  async function check(name: string, sources: Source[], reader: Reader) {
    const verified: Verified[] = []
    for (const source of sources) {
      try {
        verified.push(await registry.verify(source, { ...reader, observations: list.observations }))
      } catch (error) {
        registry.signal.throwIfAborted()
        wrong.push(`${name}, “${source.words}”: ${(error as Error).message}`)
      }
    }
    return { sources: verified.map(v => v.source), basis: strongest(verified) }
  }

  for (const input of list.entries) {
    const entry: Expectation & Partial<Proposal> = list.writtenBy === 'hand' ? Expectation.parse(input) : Proposal.parse(input)
    if (ids.has(entry.id)) throw new Error(`Duplicate expectation “${entry.id}”. Give each entry a different ID.`)
    const matches = expectations.filter(e => list.writtenBy === 'hand'
      ? e.id === list.repeated?.get(entry.id)
      : e.as === entry.as && e.surface === entry.surface && e.setup === entry.setup && e.action === entry.action && e.says === entry.says)
    // Masking can make two handwritten cases read alike. Use the offered ID only to distinguish matching entries.
    const earlier = matches.find(e => e.id === entry.id) ?? matches[0]
    // A repeated case may still cite a page observed several runs ago.
    const supplied = earlier && list.writtenBy === 'hand'
      ? entry.sources.filter(s => !earlier.sources.some(({ run, ...original }) => isDeepStrictEqual(s, original)))
      : entry.sources
    const checked = await check(entry.id, supplied, { as: entry.as })
    if (earlier) {
      const basis = checked.basis === 'current' || earlier.basis === 'idea' ? checked.basis : earlier.basis
      const evidence = new Map([...earlier.sources, ...checked.sources].map(s => [JSON.stringify(s), s]))
      expectations[expectations.indexOf(earlier)] = { ...entry, ...earlier, basis, sources: evidence.values().toArray() }
      ids.set(entry.id, earlier.id)
    } else {
      let id = 'e' + ++number
      while (used.has(id)) id = 'e' + ++number
      used.add(id)
      ids.set(entry.id, id)
      expectations.push({ ...entry, ...checked, id, writtenBy: list.writtenBy })
    }
  }

  // What the change cannot reach can be a part of a sentence, and also new words about code or tests.
  for (const { says, reason, sources } of list.exclusions ?? []) {
    if (!says.trim() || !reason.trim()) throw new Error('Name what was left out and why.')
    const checked = await check(says, sources, { part: true })
    exclusions.push({ says, reason, sources: checked.sources })
  }
  if (wrong.length) throw new Error(wrong.join('\n'))
  if (list.writtenBy === 'session' && registry.request?.trim() &&
      ![...expectations, ...exclusions].some(e => e.sources.some(s => s.from === 'request'))) {
    throw new Error('Include the request in the list. A message cannot defer part of what was asked for.')
  }
  return { ids, expectations, exclusions }
}
