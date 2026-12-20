// The screen builder and the redactor share the spelling of names and page strings.

const LINE_BREAKS = /\s*[\r\n\u2028\u2029]+\s*/g

export function oneLineName(name: string): string {
  return name.replace(LINE_BREAKS, ' ')
}

export function quotedName(name: string): string {
  return webJson(oneLineName(name))
}

export type Quote = (text: string) => string

// Page text is a JSON string, so app text with a quote, a backslash or a line break cannot forge a
// ref or a line. JSON leaves the other line terminators raw, so they are escaped too.
export const webJson: Quote = (text) =>
  JSON.stringify(text).replace(/[\u0085\u2028\u2029]/g, (c) =>
    `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
