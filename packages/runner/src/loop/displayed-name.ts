import { oneLineName, quotedName } from '@vostride/agent-qa-ctrl'

export function displayedName(name: string, mask: (value: string) => string): string {
  return mask(oneLineName(mask(name)))
}

export function printedName(name: string, mask: (value: string) => string): string {
  return mask(quotedName(displayedName(name, mask)))
}
