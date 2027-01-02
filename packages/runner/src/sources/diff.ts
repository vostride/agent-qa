import { diff } from 'node:util'

const maxLines = 1024

function lines(text: string) {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

function range(from: number, to: number) {
  return `${from === to ? from : from + 1},${to - from}`
}

// Keep the original line endings in the comparison, including a missing final newline.
function* block(sign: string, lines: string[], from: number, to: number) {
  for (let i = from; i < to; i++) {
    const line = lines[i]!
    yield sign + line
    if (!line.endsWith('\n')) yield '\n\\ No newline at end of file\n'
  }
}

// Each part that differs, with its first line and the one behind its last in both versions
function* hunks(before: string[], after: string[]) {
  let start = 0
  while (start < before.length && before[start] === after[start]) start++
  let end = before.length
  let until = after.length
  while (end > start && until > start && before[end - 1] === after[until - 1]) {
    end--
    until--
  }
  if (start === end && start === until) return
  let old = start
  let next = start
  // Myers can use quadratic space for unrelated files. Take a large replacement as one hunk.
  if (end + until - 2 * start <= maxLines) {
    let i = start
    let j = start
    for (const [op] of diff(before.slice(start, end), after.slice(start, until))) {
      if (op === 1) i++
      else if (op === -1) j++
      else {
        if (old < i || next < j) yield { before: [old, i], after: [next, j] } as const
        old = ++i
        next = ++j
      }
    }
  }
  if (old < end || next < until) yield { before: [old, end], after: [next, until] } as const
}

// Split near the middle of both versions. A block moved to the end of the file
// would otherwise make everything it passed look like a change.
function middle(before: string[], after: string[]) {
  const positions = new Map<string, number>()
  for (const [i, row] of after.entries()) positions.set(row, positions.has(row) ? -1 : i)
  let split: [number, number] | undefined
  let distance = Math.max(before.length, after.length) / 4
  for (let i = 1; i < before.length - 1; i++) {
    const j = positions.get(before[i]!)
    if (j === undefined || j < 1 || before[i - 1] !== after[j - 1] || before[i + 1] !== after[j + 1]) continue
    const away = Math.max(Math.abs(i - before.length / 2), Math.abs(j - after.length / 2))
    if (away < distance) {
      distance = away
      split = [i, j]
    }
  }
  return split
}

// A large replacement is enough for display. For a citation, separate distant edits
// so that adding a call doesn't implicate an identical one elsewhere.
export function* codeHunks(before: string[], after: string[], old = 0, next = 0): Generator<{
  before: readonly [number, number]; after: readonly [number, number]
}> {
  for (const { before: [i, end], after: [j, until] } of hunks(before, after)) {
    if (end - i + until - j > maxLines) {
      const split = middle(before.slice(i, end), after.slice(j, until))
      if (split) {
        const a = i + split[0]
        const b = j + split[1]
        yield* codeHunks(before.slice(i, a), after.slice(j, b), old + i, next + j)
        yield* codeHunks(before.slice(a + 1, end), after.slice(b + 1, until), old + a + 1, next + b + 1)
        continue
      }
    }
    yield { before: [old + i, old + end], after: [next + j, next + until] }
  }
}

export function* changes(before: string, after: string) {
  const a = lines(before)
  const b = lines(after)
  for (const { before: [old, end], after: [next, until] } of hunks(a, b)) {
    yield `@@ -${range(old, end)} +${range(next, until)} @@\n`
    yield* block('-', a, old, end)
    yield* block('+', b, next, until)
  }
}
