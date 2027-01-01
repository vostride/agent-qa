import { stripVTControlCharacters } from 'node:util'

// What an app prints could move the cursor or change the colours of the terminal
export const plain = (text: string) => stripVTControlCharacters(text).replaceAll(/[\p{Cc}--[\t\n]]/gv, '')

export const localPaths = [
  /(?:file:\/\/|\/(?:Users|home|private|tmp|var)\/|\bruns\/\d+\/)[^\s"')]+/g,
  /\/app\/[^\s"')]+:\d+(?::\d+)?/g,
]

const unicodeEscape = (character: string) => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0')

// Keep ordinary spaces and the joiners in words and emoji.
export const visibleSpaces = (text: string) => text.replaceAll(/[[\p{Z}\p{Bidi_Control}\u200b\ufeff]--[ ]]/gv, unicodeEscape)

// A line break or a carriage return can be the very difference the report needs to show.
export function literal(text: string) {
  return text.replaceAll(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, character => {
    const escaped = JSON.stringify(character).slice(1, -1)
    return escaped === character ? unicodeEscape(character) : escaped
  })
}

export function redact(text: string, environment: Record<string, string>) {
  for (const [name, value] of Object.entries(environment)) {
    if (!/credential|key|pass|secret|token/i.test(name)) continue
    // A value such as “on” is no secret, and without it nobody could read the text any more
    for (const line of value.split('\n')) if (line.length > 5) text = text.replaceAll(line, `[${name}]`)
  }
  return text.replaceAll(/(\w:\/\/[^\s/:@]*):[^\s/@]+@/g, '$1:[password]@')
}

// Decode escaped characters inside strings without parsing or rounding the numbers beside them.
export function redactJson(text: string, environment: Record<string, string>) {
  return text.replaceAll(/"(?:[^"\\]|\\.)*"/g, part => JSON.stringify(redact(JSON.parse(part), environment)))
}
