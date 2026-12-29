import { stripVTControlCharacters } from 'node:util'

// What an app prints could move the cursor or change the colours of the terminal
export const plain = (text: string) => stripVTControlCharacters(text).replaceAll(/[\p{Cc}--[\t\n]]/gv, '')

export function redact(text: string, environment: Record<string, string>) {
  for (const [name, value] of Object.entries(environment)) {
    if (!/credential|key|pass|secret|token/i.test(name)) continue
    // A value such as “on” is no secret, and without it nobody could read the text any more
    for (const line of value.split('\n')) if (line.length > 5) text = text.replaceAll(line, `[${name}]`)
  }
  return text.replaceAll(/(\w:\/\/[^\s/:@]*):[^\s/@]+@/g, '$1:[password]@')
}
