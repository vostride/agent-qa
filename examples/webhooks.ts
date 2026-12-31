import { createServer } from 'node:http'
import { json } from 'node:stream/consumers'
import type { ExtensionAPI } from '@vostride/sdk'

export default function (vostride: ExtensionAPI) {
  const calls: object[] = []

  vostride.on('test_start', ({ port }) => {
    createServer(async (request, response) => {
      if (request.url !== '/hook') return response.writeHead(404).end()
      const { event, article } = await json(request) as any
      calls.push({ Event: event, Title: article?.title })
      response.end()
    }).listen(port)
  })

  vostride.registerReading('calls', {
    description: 'What the app has sent to a customer’s webhook, the oldest first.',
    execute: () => calls,
  })
}
