// The captured provider boundary of a run-shaped `createModel`.

import {
  SecretRedactor,
  SecretStore,
  buildExtractionPrompt,
  buildScreenState,
  buildSystemPrompt,
  buildVerificationPrompt,
  composeTurnMessages,
  literalSecretMarkerRefusal,
  type StepContext,
} from '@vostride/agent-qa-runner'
import {
  APP_OBSERVED_DATA_CLOSE,
  APP_OBSERVED_DATA_OPEN,
  escapeAppObservedDataMarkers,
} from '@vostride/agent-qa-safety'
import { createModel } from '@vostride/agent-qa-model'
import type { ResolvedModelAuth } from '@vostride/agent-qa-model'
import { describe, expect, it } from 'vitest'

// Derive the AI-SDK shapes from `createModel` itself — the CLI package declares neither
// @ai-sdk/provider nor @vostride/agent-qa-schema, and this proof needs neither.
type StubLanguageModel = ReturnType<typeof createModel>
type CapturedCallOptions = Parameters<StubLanguageModel['doGenerate']>[0]
type StubGenerateResult = Awaited<ReturnType<StubLanguageModel['doGenerate']>>

const noneAuth: ResolvedModelAuth = { kind: 'none' }

const fileSecret = 'file-secret-passphrase-alpha'
const envSecret = 'env-token-passphrase-bravo'
const cookieSecret = 'cookie-session-passphrase-charlie'

function stubGenerateResult(): StubGenerateResult {
  return {
    content: [],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: {
      inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 0, text: 0, reasoning: 0 },
    },
    warnings: [],
  }
}

function createCapturingModel(mask: (text: string) => string): {
  captured: () => CapturedCallOptions | undefined
  model: StubLanguageModel
} {
  let captured: CapturedCallOptions | undefined
  const stub: StubLanguageModel = {
    specificationVersion: 'v4',
    provider: 'stub',
    modelId: 'stub',
    supportedUrls: {},
    async doGenerate(params) {
      captured = params
      return stubGenerateResult()
    },
    async doStream() {
      return { stream: new ReadableStream() }
    },
  }
  const model = createModel(
    {
      provider: 'openai-compatible',
      model: 'override-model',
      baseURL: 'http://localhost:11434/v1',
      auth: { mode: 'none' },
    },
    noneAuth,
    mask,
    { languageModels: { 'override-model': stub } },
  )
  return { captured: () => captured, model }
}

function promptRequest(text: string): CapturedCallOptions {
  return {
    prompt: [
      {
        role: 'user',
        content: [{ type: 'text', text }],
      },
    ],
  }
}

function capturedUserText(captured: CapturedCallOptions | undefined): string {
  expect(captured).toBeDefined()
  const message = captured?.prompt[0]
  expect(message?.role).toBe('user')
  if (message?.role !== 'user') throw new Error('expected captured user message')

  const part = message.content[0]
  expect(part?.type).toBe('text')
  if (part?.type !== 'text') throw new Error('expected captured text part')

  return part.text
}

describe('a run-shaped model masks declared values', () => {
  it('a run-shaped model masks the declared value and nothing else', async () => {
    const redactor = new SecretRedactor(
      SecretStore.fromEnvContent(`MY_SERVICE_SECRET=${fileSecret}`),
    )
    const { captured, model } = createCapturingModel((text) => redactor.redactString(text))

    await model.doGenerate(
      promptRequest(`file=${fileSecret} env=${envSecret} cookie=${cookieSecret}`),
    )

    expect(capturedUserText(captured())).toBe(
      `file=[secret:MY_SERVICE_SECRET] env=${envSecret} cookie=${cookieSecret}`,
    )
    expect(JSON.stringify(captured())).not.toContain(fileSecret)
  })
})

describe("a declared value inside a button's name", () => {
  describe.each(['web', 'android', 'ios'] as const)('on %s', (platform) => {
    const quoted = 'orchard"sample\\sprout'
    it.each([
      { kind: 'a quote and a backslash', value: quoted },
      { kind: 'a quote, a backslash and U+0085', value: quoted + '\u0085leaf' },
      { kind: 'a line break', value: 'orchard\nsprout' },
    ])('sends the provider a masked name inside the frame for $kind', async ({ value }) => {
      const redactor = new SecretRedactor(new SecretStore({ LABEL: value }))
      const { captured, model } = createCapturingModel((text) => redactor.redactString(text))
      const context: StepContext = {
        stepInstruction: 'Open the item',
        testName: 'Item details',
        previousSteps: [],
        plannerModel: model,
        verifierModel: model,
      }
      const { state } = buildScreenState({
        platform,
        nodes: [{ role: 'button', name: `Open ${value}` }],
        viewport: { width: 390, height: 844 },
        scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 844 },
        coordSpace: 'viewport',
        timestamp: 1700000000000,
      })
      const observation = composeTurnMessages(context, state).at(-2)?.content
      if (typeof observation !== 'string') throw new Error('Expected a text observation')
      const printed = observation.match(/^- button "Open (.+)" \[ref=e1\]$/m)?.[1]
      if (!printed) throw new Error('Expected a value inside the button name')
      if (value === quoted) expect(printed === JSON.stringify(value).slice(1, -1)).toBe(true)
      expect(observation.includes(value)).toBe(false)

      await model.doGenerate(promptRequest(observation))

      const request = captured()
      const text = capturedUserText(request)
      expect(text.includes(printed)).toBe(false)
      const lines = text.split('\n')
      const open = lines.indexOf(APP_OBSERVED_DATA_OPEN)
      const button = lines.indexOf('- button "Open [secret:LABEL]" [ref=e1]')
      expect(open).toBeGreaterThanOrEqual(0)
      expect(button).toBeGreaterThan(open)
      expect(lines.indexOf(APP_OBSERVED_DATA_CLOSE)).toBeGreaterThan(button)

      const serialized = JSON.stringify(request)
      expect(serialized.includes(value)).toBe(false)
      expect(serialized.includes(printed)).toBe(false)
      expect(serialized.includes(JSON.stringify(printed).slice(1, -1))).toBe(false)
    })

    async function checkName(
      value: string,
      words: string[],
      { before = '', after = '', rewritten = false } = {},
    ) {
      const name = `Open ${before}${value}${after}`
      const escaped = escapeAppObservedDataMarkers(name)
      if (rewritten) expect(escaped.includes(value)).toBe(false)
      else expect(escaped.includes(value)).toBe(true)

      const redactor = new SecretRedactor(new SecretStore({ LABEL: value }))
      const mask = (text: string) => redactor.redactString(text)
      const { captured, model } = createCapturingModel(mask)
      const context: StepContext = {
        stepInstruction: 'Open the item',
        testName: 'Item details',
        previousSteps: [],
        plannerModel: model,
        verifierModel: model,
      }
      const { state } = buildScreenState({
        platform,
        nodes: [{ role: 'button', name }],
        viewport: { width: 390, height: 844 },
        scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 844 },
        coordSpace: 'viewport',
        timestamp: 1700000000000,
      })
      function observation(input: StepContext) {
        const text = composeTurnMessages(input, state).at(-2)?.content
        if (typeof text !== 'string') throw new Error('Expected a text observation')
        return text
      }

      const plain = observation(context)
      const printed = plain.split('\n').find((line) => line.startsWith('- button "Open '))
      if (!printed) throw new Error('Expected a button line')
      const masked = observation({ ...context, observedTextMask: mask })
      const replacement = `- button "Open ${before}[secret:LABEL]`
      for (const prompt of rewritten ? [masked] : [masked, plain]) {
        await model.doGenerate(promptRequest(prompt))
        const request = captured()
        const text = capturedUserText(request)
        expect(text.includes(printed)).toBe(false)
        const lines = text.split('\n')
        expect(lines.includes(APP_OBSERVED_DATA_OPEN)).toBe(true)
        expect(lines.includes(APP_OBSERVED_DATA_CLOSE)).toBe(true)
        const inside = lines.slice(
          lines.indexOf(APP_OBSERVED_DATA_OPEN) + 1,
          lines.indexOf(APP_OBSERVED_DATA_CLOSE),
        )
        expect(inside.join('\n').includes(replacement)).toBe(true)
        const serialized = JSON.stringify(request)
        expect(serialized.includes(value)).toBe(false)
        for (const word of words) expect(serialized.includes(word)).toBe(false)
      }
      if (rewritten) expect(masked.includes(`${replacement}${after}"`)).toBe(true)
    }

    it.each([
      { kind: 'a quote and a backslash', value: quoted },
      { kind: 'a quote, a backslash and U+0085', value: quoted + '\u0085leaf' },
      { kind: 'a line break', value: 'orchard\nsprout' },
    ])('masks $kind before the frame', async ({ value }) => {
      await checkName(value, ['orchard', 'sprout'])
    })

    describe.each([
      ['opening', APP_OBSERVED_DATA_OPEN],
      ['closing', APP_OBSERVED_DATA_CLOSE],
    ])('with the %s marker', (_, marker) => {
      it('masks a value spanning the marker before the frame', async () => {
        await checkName(`orchard"\\\u0085${marker}sprout`, ['orchard', 'sprout'], {
          rewritten: true,
        })
      })

      it('masks part of a marker up to its last character before the frame', async () => {
        await checkName(`orchard${marker.slice(0, -1)}`, ['orchard'], {
          after: marker.slice(-1),
          rewritten: true,
        })
      })

      it('masks part of a marker from its midpoint before the frame', async () => {
        const half = Math.floor(marker.length / 2)
        await checkName(`${marker.slice(half)}sprout`, ['sprout'], {
          before: marker.slice(0, half),
          rewritten: true,
        })
      })

      it('a value the rewrite leaves alone stays masked before the frame and after', async () => {
        await checkName(`orchard${marker.slice(0, 1)}`, ['orchard'], { after: marker.slice(1) })
      })
    })
  })
})

describe('the verifier and the model-read capture at the provider', () => {
  describe.each(['web', 'android', 'ios'] as const)('on %s', (platform) => {
    describe.each([
      ['opening', APP_OBSERVED_DATA_OPEN],
      ['closing', APP_OBSERVED_DATA_CLOSE],
    ])('with the %s marker', (_, marker) => {
      const half = Math.floor(marker.length / 2)
      describe.each([
        {
          shape: 'a whole marker',
          value: `orchard"\\\u0085${marker}sprout`,
          words: ['orchard', 'sprout'],
        },
        {
          shape: 'part of a marker up to its last character',
          value: `orchard${marker.slice(0, -1)}`,
          words: ['orchard'],
          after: marker.slice(-1),
        },
        {
          shape: 'part of a marker from its midpoint',
          value: `${marker.slice(half)}sprout`,
          words: ['sprout'],
          before: marker.slice(0, half),
        },
      ])('$shape', ({ value, words, before = '', after = '' }) => {
        const label = `${before}${value}${after}`
        const replacement = `${before}[secret:LABEL]${after}`
        const geometry = {
          platform,
          viewport: { width: 390, height: 844 },
          scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 844 },
          coordSpace: 'viewport',
          timestamp: 1700000000000,
        } as const
        const open = { role: 'button', name: `Open ${label}` }
        const close = { role: 'button', name: `Close ${label}` }
        const volume = {
          role: 'slider',
          name: `Volume ${label}`,
          attributes: { valuenow: '40', valuemin: '0' },
        }
        const start = buildScreenState({ ...geometry, nodes: [open] }).state

        async function checkRequest(
          build: (mask?: (text: string) => string) => string,
          frames: [heading: string, prefix: string][],
        ) {
          expect(escapeAppObservedDataMarkers(open.name).includes(value)).toBe(false)
          const redactor = new SecretRedactor(new SecretStore({ LABEL: value }))
          const mask = (text: string) => redactor.redactString(text)
          const { captured, model } = createCapturingModel(mask)
          const plain = build().split('\n')
          await model.doGenerate(promptRequest(build(mask)))

          const request = captured()
          const text = capturedUserText(request)
          const lines = text.split('\n')
          for (const [heading, prefix] of frames) {
            const printed = plain.find((line) => line.startsWith(prefix))
            if (!printed) throw new Error('Expected an unmasked control line')
            expect(text.includes(printed)).toBe(false)
            const index = lines.indexOf(heading)
            expect(index >= 0 && lines[index + 1] === APP_OBSERVED_DATA_OPEN).toBe(true)
            const end = lines.indexOf(APP_OBSERVED_DATA_CLOSE, index + 2)
            expect(end > index + 2).toBe(true)
            const inside = lines.slice(index + 2, end)
            expect(inside.some((line) => line.startsWith(`${prefix}${replacement}"`))).toBe(true)
          }
          const serialized = JSON.stringify(request)
          expect(serialized.includes(value)).toBe(false)
          for (const word of words) expect(serialized.includes(word)).toBe(false)
        }

        function verification(withRecord: boolean, mask?: (text: string) => string) {
          const nodes = withRecord ? [close, volume] : [close]
          const final = buildScreenState({ ...geometry, nodes }).state
          return buildVerificationPrompt(
            'Wait',
            start,
            final,
            { type: 'delay', ms: 500 },
            false,
            undefined,
            undefined,
            undefined,
            undefined,
            withRecord ? { startScreen: start, actions: [], reads: [], carried: [] } : undefined,
            mask,
          )
        }

        it('masks screens and limits before the frame for a verifier with a record', async () => {
          await checkRequest((mask) => verification(true, mask), [
            ['Screen at the start of the step:', '- button "Open '],
            ['Screen now (settled, after the last action):', '- button "Close '],
            ['Screen now (settled, after the last action):', '- slider "Volume '],
            ['Controls with reported limits:', 'slider "Volume '],
          ])
        })

        it('masks both screens before the frame for a verifier without a record', async () => {
          await checkRequest((mask) => verification(false, mask), [
            ['Screen BEFORE action:', '- button "Open '],
            ['Screen AFTER action:', '- button "Close '],
          ])
        })

        it('masks the screen before the frame in a capture prompt', async () => {
          await checkRequest(
            (mask) => buildExtractionPrompt({ method: 'ai', variableName: 'item' }, start, mask),
            [['Current screen state:', '- button "Open ']],
          )
        })
      })
    })
  })
})

type CapturedPrompt = CapturedCallOptions['prompt']

function conversationRequest(input: {
  system: string
  user: string
  toolCallInput: Record<string, unknown>
  toolErrorText: string
}): CapturedCallOptions {
  const prompt: CapturedPrompt = [
    { role: 'system', content: input.system },
    { role: 'user', content: [{ type: 'text', text: input.user }] },
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', toolCallId: 'call-1', toolName: 'fill', input: input.toolCallInput },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'call-1',
          toolName: 'fill',
          output: { type: 'error-text', value: input.toolErrorText },
        },
      ],
    },
  ]
  return { prompt }
}

function capturedSystemText(captured: CapturedCallOptions | undefined): string {
  const message = captured?.prompt.find((entry) => entry.role === 'system')
  if (message?.role !== 'system') throw new Error('expected captured system message')
  return message.content
}

function capturedToolErrorText(captured: CapturedCallOptions | undefined): string {
  const message = captured?.prompt.find((entry) => entry.role === 'tool')
  if (message?.role !== 'tool') throw new Error('expected captured tool message')
  const part = message.content[0]
  if (part?.type !== 'tool-result' || part.output.type !== 'error-text') {
    throw new Error('expected captured error-text tool result')
  }
  return part.output.value
}

function capturedUserTextIn(captured: CapturedCallOptions | undefined): string {
  const message = captured?.prompt.find((entry) => entry.role === 'user')
  if (message?.role !== 'user') throw new Error('expected captured user message')
  const part = message.content[0]
  if (part?.type !== 'text') throw new Error('expected captured text part')
  return part.text
}

describe('declared values in markers, templates and object keys', () => {
  it('Rule 23, the literal-marker refusal and step text reach the model with the template intact', async () => {
    const value = 'hunter2-gap-61'
    const redactor = new SecretRedactor(SecretStore.fromEnvContent(`PW=${value}`))
    const { captured, model } = createCapturingModel((text) => redactor.redactString(text))
    const system = buildSystemPrompt()
    const refusal = literalSecretMarkerRefusal({ text: '[secret:PW]' })
    expect(refusal).toBeDefined()

    await model.doGenerate(
      conversationRequest({
        system,
        user: `Type {{secret:PW}} into the field; the old code was ${value}`,
        toolCallInput: { text: '[secret:PW]' },
        toolErrorText: refusal!,
      }),
    )

    expect(capturedSystemText(captured())).toBe(system)
    expect(capturedSystemText(captured())).toContain('use {{secret:NAME}} verbatim')
    expect(capturedUserTextIn(captured())).toBe(
      'Type {{secret:PW}} into the field; the old code was [secret:PW]',
    )
    expect(capturedToolErrorText(captured()).endsWith('Use {{secret:PW}} to type the secret.')).toBe(
      true,
    )
    expect(JSON.stringify(captured())).not.toContain(value)
  })

  it('a declared value hidden in a marker or template never reaches the model', async () => {
    const redactor = new SecretRedactor(SecretStore.fromEnvContent('PW=hunter2'))
    const { captured, model } = createCapturingModel((text) => redactor.redactString(text))

    await model.doGenerate(
      promptRequest('use {{secret:hunter2}} or [secret:hunter2] or {{secret:PW}}'),
    )

    expect(capturedUserText(captured())).toContain('{{secret:PW}}')
    expect(JSON.stringify(captured())).not.toContain('hunter2')
  })

  it('a declared value used as an object key never reaches the model', async () => {
    const value = 'qa-admin-42'
    const redactor = new SecretRedactor(SecretStore.fromEnvContent(`USER=${value}`))
    const { captured, model } = createCapturingModel((text) => redactor.redactString(text))

    await model.doGenerate({
      prompt: [
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'call-1',
              toolName: 'fill',
              input: { map: { [value]: 1 } },
            },
          ],
        },
      ],
    })
    expect(JSON.stringify(captured())).toContain('"[secret:USER]":1')
    expect(JSON.stringify(captured())).not.toContain(value)

    await model.doGenerate({
      prompt: [
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'call-1',
              toolName: 'read',
              output: { type: 'json', value: { localStorage: { [`session:${value}`]: 'x' } } },
            },
          ],
        },
      ],
    })
    expect(JSON.stringify(captured())).toContain('"session:[secret:USER]":"x"')
    expect(JSON.stringify(captured())).not.toContain(value)
  })
})

describe('declared values against template braces', () => {
  it('a declared value against a template brace is never sent raw', async () => {
    const redactor = new SecretRedactor(new SecretStore({ PW: 'ab{', TAIL: '}tail9' }))
    const { captured, model } = createCapturingModel((text) => redactor.redactString(text))

    await model.doGenerate({
      prompt: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'ab{{secret:PW}}' },
            { type: 'text', text: '{{secret:PW}}tail9 end' },
          ],
        },
      ],
    })

    expect(JSON.stringify(captured())).not.toContain('ab{')
    expect(JSON.stringify(captured())).not.toContain('}tail9')
  })

  it('a template whose name holds a declared value is not sent verbatim', async () => {
    const redactor = new SecretRedactor(new SecretStore({ PIN: '42', KEY_42: 'v-key-0417' }))
    const { captured, model } = createCapturingModel((text) => redactor.redactString(text))

    await model.doGenerate(promptRequest('use {{secret:KEY_42}} now'))

    expect(capturedUserText(captured())).toBe('use [secret:KEY_42] now')
    expect(JSON.stringify(captured())).not.toContain('{{secret:KEY_42}}')
    expect(JSON.stringify(captured())).not.toContain('v-key-0417')
  })
})

describe('declared brace values inside templates', () => {
  it('a declared brace value inside a template never reaches the provider', async () => {
    for (const [name, value] of [['B', '}'], ['B', '{{'], ['X', 'W}']] as const) {
      const redactor = new SecretRedactor(new SecretStore({ PW: 'hunter2', [name]: value }))
      const { captured, model } = createCapturingModel((text) => redactor.redactString(text))

      await model.doGenerate(promptRequest('type {{secret:PW}} now'))

      const text = capturedUserText(captured())
      expect(text, value).not.toContain('{{secret:PW}}')
      expect(text, value).not.toContain(value)
      expect(JSON.stringify(captured()), value).not.toContain('hunter2')
      if (value === 'W}') expect(JSON.stringify(captured())).not.toContain(value)
    }
  })
})
