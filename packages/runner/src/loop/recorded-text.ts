// A declared value in verdict evidence can match before or after whitespace is folded.

function collapse(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

export function recordedText(text: string, mask: (value: string) => string): string {
  const folded = collapse(mask(text))
  return collapse(mask(folded))
}
