import { plain, visibleSpaces } from '../plain.ts'
import type { Detail } from './evidence.ts'

function clean(text: string, kind?: 'value') {
  const local = plain(text).toWellFormed()
    .replaceAll(/(?:file:\/\/|\/(?:Users|home|private|tmp|var)\/|\bruns\/\d+\/)[^\s"')]+/g, '[file]')
    .replaceAll(/\/app\/[^\s"')]+:\d+(?::\d+)?/g, '[file]')
  // An escape before runs/ would hide the word boundary used to remove local paths.
  return (kind ? visibleSpaces(local) : local).replaceAll(/[\p{Bidi_Control}\p{Zl}\p{Zp}\t]/gu, ' ')
}

function shorten(text: string, limit: number) {
  if (text.length <= limit) return text
  const cut = text.slice(0, limit - 1)
  return (cut.isWellFormed() ? cut : cut.slice(0, -1)) + '…'
}

// Only the report's labels start at the margin. Even a closing fence from
// the app starts at least four spaces in, so it stays inside the code block.
export function markdown(title: string, details: Detail[]) {
  const lines = details.filter(([name]) => name !== 'Picture' && name !== 'File').map(([name, value, kind]) => {
    const body = clean([value].flat().join('\n'), kind) || '(empty)'
    return name.padEnd(12) + body.replaceAll('\n', '\n            ')
  })
  const limit = 30_000 - 8
  let body = lines.join('\n')
  if (body.length > limit) {
    // Keep the steps even when a single reading fills the ticket.
    const share = Math.max(60, Math.floor(limit / lines.length) - 1)
    body = shorten(lines.map(line => shorten(line, share)).join('\n'), limit)
  }
  return {
    title: shorten(clean(title).replaceAll(/\s+/g, ' ').replaceAll('@', '＠').trim() || 'Verification failed', 200),
    text: '```\n' + body + '\n```',
  }
}
