import { wrapLanguageModel, type LanguageModel } from 'ai'
import { createMaskingMiddleware } from '@vostride/agent-qa-safety'

type Model = Extract<LanguageModel, { specificationVersion: 'v4' }>
type Part = Awaited<ReturnType<Model['doGenerate']>>['content'][number]

export function recordingModel(
  mask: (value: string) => string,
  reply: (text: string) => Extract<Part, { type: 'text' | 'tool-call' }>,
): Model {
  const model: Model = {
    specificationVersion: 'v4',
    provider: 'local',
    modelId: 'recorder',
    supportedUrls: {},
    async doGenerate({ prompt }) {
      const text = prompt
        .filter((message) => message.role === 'user')
        .flatMap((message) => message.content)
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n')
      const part = reply(text)
      const reason = part.type === 'text' ? 'stop' : 'tool-calls'
      return {
        content: [part],
        finishReason: { unified: reason, raw: reason },
        usage: {
          inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 0, text: 0, reasoning: 0 },
        },
        warnings: [],
      }
    },
    async doStream() {
      throw new Error('The recording model only generates complete replies')
    },
  }
  return wrapLanguageModel({ model, middleware: createMaskingMiddleware(mask) })
}

export function nameExamples(marker: string) {
  const declared = `pebble ${marker} violet`
  const name = (before: string, after = ' ') => `Open pebble${before}${marker}${after}violet`
  return {
    space: { name: name(' '), declared },
    LF: { name: name('\n'), declared },
    CRLF: { name: name('\r\n'), declared },
    'line separator': { name: name('\u2028'), declared },
    'paragraph separator': { name: name('\u2029'), declared },
    'break after the marker': { name: name(' ', '\n'), declared },
    'break on both sides': { name: name('\n', '\n'), declared },
    'only once quoted': {
      name: `Open pebble" ${marker} violet`,
      declared: `pebble\\" ${marker} violet`,
    },
  }
}
