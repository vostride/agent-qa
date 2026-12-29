type Passage = { words: string; line?: number; through?: number; under?: string }
type Format = 'prose' | 'document' | 'code'
type Row = { text: string; indent: number }
type Block = { line: number; rows: Row[]; heading: string; code: boolean; blockquote: boolean }

const marker = /^(?:#{1,6}|[-*+•]|\d+[.)])\s+(?:\[[ x]\]\s+)?/i
const numbered = /^\d+\.\s/
const prefix = /^(?:>\s*)+/
const bar = /\s*(?<!\\)\|\s*/g
// What stands between two sentences. Chinese and Japanese need no space there.
const gap = /(?<=\p{STerm}["'*_\p{Pe}\p{Pf}]*)\s+|(?<=[。！？])(?=[\p{L}\p{N}])/gu

function title(name: string) {
  return name.replaceAll(/^[#*\s]+|[#*.:\s]+$/g, '')
}

// An empty line, a heading and a row of a table separate blocks, and so does the code in a document.
function* blocks(text: string, format: Format) {
  let heading = ''
  let fence = ''
  let list = false
  let block: Block | undefined
  for (const [i, raw] of text.split(/\r\n?|\n/).entries()) {
    // A greater-than sign in a wrapped condition is part of the text.
    const blockquote: boolean = block?.blockquote ?? (format === 'document' && raw.trimStart().startsWith('>'))
    const row = blockquote ? raw.trim().replace(prefix, '') : raw.trim()
    const edge = format === 'document' && /^(?:`{3,}|~{3,})/.exec(row)?.[0]
    const opening = !fence && !!edge
    const closing = !!fence && !!edge && edge.startsWith(fence)
    if (opening) fence = edge
    // Four spaces make code, unless they continue a point of a list.
    const indented = format === 'document' && /^(?: {4}|\t)/.test(raw)
    const code: boolean = !!fence || format === 'code' || (block?.code ? indented || !row : !block && !list && indented && !!row)
    const topic: boolean = !code && /^#{1,6}\s/.test(row)
    if (block && (opening || topic || block.code !== code || (!code && (!row || row.startsWith('|'))))) {
      yield block
      block = undefined
    }
    if (!code) {
      if (!row) continue
      list = !topic && (marker.test(row) || (list && (!!block || /^\s/.test(raw))))
    }
    if (topic) heading = title(row)
    block ??= { line: i + 1, rows: [], heading, code, blockquote }
    block.rows.push({ text: row, indent: raw.trimEnd().length - row.length })
    if (closing || topic) {
      yield block
      block = undefined
    }
    if (closing) fence = ''
  }
  if (block) yield block
}

// A block as one text, with all places where a sentence, a point of a list or a cell of a table begins or ends.
// The end of a line is no such place, because a condition can follow on the next one.
function paragraph({ rows, code }: Block) {
  let text = ''
  let label = ''
  const starts: { start: number; label: string }[] = []
  const borders = new Set([0])
  const markers = new Set<number>()
  let listIndent = -1
  for (const [i, { text: row, indent }] of rows.entries()) {
    const end = text.length
    // A lone number can finish a sentence inside a list item. Two numbers at the same indent start a list.
    const next = rows[i + 1]
    const wrappedNumber = end && indent > listIndent && numbered.test(row) &&
      !(next?.indent === indent && numbered.test(next.text)) && !/[\p{STerm}:]$/u.test(text)
    if (starts.length) text += ' '
    const start = text.length
    const point = code || wrappedNumber ? undefined : marker.exec(row)?.[0]
    if (point) {
      label = ''
      listIndent = indent
      markers.add(start)
      borders.add(end).add(start).add(start + point.length)
    }
    label = /^\*\*[^*]+\*\*(?=.)/.exec(row.slice(point?.length))?.[0] ?? label
    if (row.startsWith('|')) for (const { index, 0: { length } } of row.matchAll(bar)) borders.add(start + index).add(start + index + length)
    starts.push({ start, label })
    text += row
  }
  borders.add(text.length)
  if (!code) for (const { index, 0: { length } } of text.matchAll(gap)) borders.add(index).add(index + length)

  // A label such as “**Search.**” is no sentence of its own, unless nothing else is quoted.
  // A full stop comes and goes with what stands around the sentence. Code has no sentences.
  function sentences(from = 0, to = text.length) {
    if (code) return []
    const places = [...borders].filter(at => at >= from && at <= to).toSorted((a, b) => a - b)
    const all = places.map((at, i) => markers.has(at) ? '' : text.slice(at, places[i + 1] ?? to).trim()).filter(Boolean)
    const said = all.filter(words => !starts.some(row => row.label === words))
    return (said.length ? said : all).map(words => words.replace(/[.。]$/, ''))
  }
  return { text, starts, borders, sentences }
}

export function sentences(text: string) {
  return new Set(blocks(text, 'document').flatMap(block => paragraph(block).sentences()))
}

// Returns the sentences in a quotation, or nothing if the words don't stand there. Words that cut off
// a part of a sentence only count with `part`.
export function quoted(text: string, quote: Passage, { format = 'prose', part }: { format?: Format; part?: boolean } = {}) {
  const lines = quote.words.trim().split(/\r\n?|\n/).map(row => row.trim())
  const literal = lines.join(' ')
  for (const block of blocks(text, format)) {
    const first = quote.line === undefined ? 0 : quote.line - block.line
    const last = quote.through === undefined ? block.rows.length - 1 : quote.through - block.line
    if (block.rows[first] === undefined || block.rows[last] === undefined) continue
    const words = block.blockquote ? lines.map(row => row.replace(prefix, '')).join(' ') : literal
    if (!words) continue
    const { text, starts, borders, sentences } = paragraph(block)
    const from = (row: number) => starts[row]?.start ?? Infinity
    const next = quote.line === undefined ? Infinity : from(first + 1)
    for (let i = text.indexOf(words, from(first)); i !== -1 && i < next; i = text.indexOf(words, i + 1)) {
      const end = i + words.length
      if (!part && !block.code && !(borders.has(i) && borders.has(end))) continue
      if (quote.through !== undefined && (end <= from(last) || end > from(last + 1))) continue
      const { label } = starts.findLast(({ start }) => start <= i)!
      if (quote.under && ![block.heading, title(label)].includes(title(quote.under))) continue
      return sentences(i, end)
    }
  }
}

// A generic assurance can stand next to a specific promise. Only set the whole
// quotation aside when every sentence provides context alone.
function context(text: string) {
  if (/\b(?:if|unless|when|until|while|except)\b/i.test(text)) return false
  return /^nothing (?:has )?change[sd]?(?: for (?:the )?[\p{L}-]+(?: who use [^,.]+)?)?$/iu.test(text)
    || /^(?:there (?:are|were) )?no (?:functional |user[- ]visible |behaviou?r(?:al)? )?changes?(?: in behaviou?r)?$/i.test(text)
    || /^(?:internal )?refactor(?:s|ed|ing)?\b(?!.*\b(?:to|so|and|that|which)\b)[^,.:]*$/i.test(text)
    || /\b(?:uses?|calls?|shares?) (?:the )?(?:\w+(?:\(\))? (?:function|helper|method)|[a-z]+[A-Z]\w*\b)(?: now)?$/.test(text)
    || /\b(?:is|are|looks?|appears?) (?:now )?(?:gr[ae]y|pale|bold|italic|red|blue|green|white|black)$/i.test(text)
    || /\b(?:follows?|will (?:come|follow)) later$/i.test(text)
}

export function contextOnly(sentences: string[]) {
  return sentences.every(context)
}
