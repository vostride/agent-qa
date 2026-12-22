import { oneLineName, quotedName } from '@vostride/agent-qa-ctrl'
import { escapeAppObservedDataMarkers } from '@vostride/agent-qa-safety'

export function displayedName(name: string, mask: (value: string) => string): string {
  return mask(oneLineName(mask(name)))
}

export function printedName(name: string, mask: (value: string) => string): string {
  return mask(quotedName(displayedName(name, mask)))
}

export function nameShownWith(mask: (value: string) => string): (name: string) => string {
  return (name) => escapeAppObservedDataMarkers(displayedName(name, mask))
}
