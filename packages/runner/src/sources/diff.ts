import { diff } from 'node:util'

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

export function* changes(before: string, after: string) {
  const a = lines(before)
  const b = lines(after)
  let start = 0
  while (start < a.length && a[start] === b[start]) start++
  while (a.length > start && b.length > start && a.at(-1) === b.at(-1)) {
    a.pop()
    b.pop()
  }
  if (start === a.length && start === b.length) return
  let old = start
  let next = start
  function* hunk(end: number, until: number) {
    if (old === end && next === until) return
    yield `@@ -${range(old, end)} +${range(next, until)} @@\n`
    yield* block('-', a, old, end)
    yield* block('+', b, next, until)
  }

  // Myers can use quadratic space for unrelated files. Stream a large replacement as one hunk.
  if (a.length + b.length - 2 * start <= 1024) {
    let i = start
    let j = start
    for (const [op] of diff(a.slice(start), b.slice(start))) {
      if (op === 1) i++
      else if (op === -1) j++
      else {
        yield* hunk(i, j)
        old = ++i
        next = ++j
      }
    }
  }
  yield* hunk(a.length, b.length)
}
