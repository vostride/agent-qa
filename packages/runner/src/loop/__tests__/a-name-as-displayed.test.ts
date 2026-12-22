import { describe, expect, it } from 'vitest'
import {
  buildScreenState,
  oneLineName,
  quotedName,
  SecretRedactor,
  SecretStore,
} from '@vostride/agent-qa-ctrl'
import { APP_OBSERVED_DATA_CLOSE, APP_OBSERVED_DATA_OPEN } from '@vostride/agent-qa-safety'
import { displayedName, printedName } from '../displayed-name.js'
import { asObserved, framedScreen } from '../prompts.js'
import { nameExamples } from './recording-model.js'

describe.each([
  ['opening', APP_OBSERVED_DATA_OPEN],
  ['closing', APP_OBSERVED_DATA_CLOSE],
])('a name with the %s marker', (_, marker) => {
  for (const [input, { name, declared }] of Object.entries(nameExamples(marker))) {
    it.each(['web', 'android', 'ios'] as const)(
      `masks a name as a tree prints it on %s with ${input}`,
      (platform) => {
        const redactor = new SecretRedactor(SecretStore.fromEnvContent(`LABEL=${declared}`))
        const mask = (text: string) => redactor.redactString(text)
        const { state } = buildScreenState({
          platform,
          nodes: [{ role: 'button', name, bounds: { x: 12, y: 12, width: 190, height: 38 } }],
          viewport: { width: 390, height: 840 },
          coordSpace: 'viewport',
          timestamp: 1700000000000,
          scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 840 },
        })
        const line = framedScreen(state.tree, mask)
          .split('\n')
          .find((part) => part.startsWith('- button '))
        const printed = printedName(name, mask)
        expect(state.elements[0].name === name).toBe(true)
        expect(displayedName(name, asObserved) === oneLineName(name)).toBe(true)
        expect(printedName(name, asObserved) === quotedName(name)).toBe(true)
        expect.soft(line?.includes(printed)).toBe(true)
        expect.soft(printed.includes(mask(declared))).toBe(true)
        expect.soft(printed.includes(declared)).toBe(false)
      },
    )
  }
})
