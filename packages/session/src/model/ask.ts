import { isDeepStrictEqual } from 'node:util'
import { Id } from '@vostride/protocol/base'
import type { Picture, SessionResult, ToolCall } from '@vostride/protocol/session'
import { z } from 'zod'
import { claude, ClaudeError } from './claude.ts'
import { serveTools, type Tool } from './tools.ts'

const model = 'claude-opus-5-6'
const prefix = 'mcp__vostride__'
const count = z.int().nonnegative()
const usage = z.object({
  input_tokens: count, output_tokens: count,
  cache_creation_input_tokens: count.optional(), cache_read_input_tokens: count.optional(),
})
const init = z.object({
  claude_code_version: z.string().regex(/^\d+\.\d+\.\d+$/),
  model: z.string(), tools: z.array(z.string()), apiKeySource: z.string().optional(),
})
const event = z.object({
  type: z.string(), subtype: z.string().optional(), error: z.string().optional(), api_error: z.string().optional(),
})
const message = z.object({
  message: z.object({ model: z.string().optional(), content: z.array(z.looseObject({ type: z.string() })) }),
})
const use = z.object({ id: Id, name: z.string(), input: z.unknown() })
const denial = z.object({ tool_use_id: Id })
const result = z.object({ tool_use_id: Id, is_error: z.boolean().default(false) })
const end = z.object({
  subtype: z.string(), is_error: z.boolean(), terminal_reason: z.string(), stop_reason: z.string().nullable().optional(),
  num_turns: count, usage, structured_output: z.unknown().optional(),
  modelUsage: z.record(z.string(), z.object({ canonicalModel: z.string().optional() })).optional(),
  permission_denials: z.array(z.unknown()).optional(),
})

type Question<Answer> = {
  system: string
  request: string
  pictures?: Picture[]
  tools: Tool[]
  submission?: ToolCall['name']
  requiredResults?: ReadonlySet<string>
  shape?: z.ZodType<Answer>
  rounds: number
  seconds: number
  signal: AbortSignal
}

function checkError(...reasons: (string | undefined | null)[]) {
  const codes = new Set(reasons)
  if (codes.has('authentication_failed') || codes.has('permission_denied')) {
    throw new ClaudeError('refused', 'Claude Code needs a valid sign-in. Sign in to Claude Code and try again.')
  }
  if (codes.has('rate_limit') || codes.has('billing_error') || codes.has('rate_limit_error')) {
    throw new ClaudeError('limit', 'Claude reached the usage limit for this account.')
  }
  if (codes.has('refusal')) throw new ClaudeError('refused', 'Claude declined this request.')
  if (codes.has('max_turns') || codes.has('error_max_turns')) throw new ClaudeError('too long', 'Claude reached the turn limit.')
  if (codes.has('prompt_too_long') || codes.has('request_too_large') || codes.has('max_tokens') || codes.has('model_context_window_exceeded')) {
    throw new ClaudeError('too long', 'The question or answer was too long for Claude.')
  }
  if (codes.has('model_not_found')) throw new ClaudeError('not reachable', 'Claude Opus 5.6 is unavailable.')
  if (codes.has('connection_failed') || codes.has('server_error') || codes.has('api_error')) {
    throw new ClaudeError('not reachable', 'Claude Code could not get an answer from Claude.')
  }
}

function unusable(detail: string): never {
  throw new ClaudeError('unusable', detail)
}

const wrongModel = 'Claude Code did not use Claude Opus 5.6.'
const notAllowed = 'Claude Code denied permission to use a tool that vostride needs.'
const lost = 'Claude Code did not receive a tool result. The call may have taken effect.'

export async function ask<Answer = never>({ system, request, pictures, tools, submission, requiredResults, shape, rounds, seconds, signal }: Question<Answer>) {
  signal.throwIfAborted()
  const granted = new Map(tools.map((tool) => [prefix + tool.name, tool]))
  const pending = new Map<string, { name: string; input: unknown; received?: Set<string> }>()
  const finished = new Set<string>()
  const denied = new Set<string>()
  const called = new Map<string, { name: string; refused?: boolean }>()
  const accepted: string[] = []
  const report: Pick<SessionResult, 'accepted' | 'version' | 'rounds' | 'usage'> = { accepted }
  let available: Set<string> | undefined
  let error: string | undefined
  let apiError: string | undefined
  let acceptedSubmission = false
  let submitted: unknown
  let last: z.infer<typeof end> | undefined

  // The client can run a whole batch in sequence even though Claude wrote all the calls at once.
  function premature(received?: Set<string>) {
    return received && requiredResults && !requiredResults.isSubsetOf(received)
  }

  // Check both sides. The tool may have run even if the answer never reached Claude.
  const observed: Tool[] = tools.map((tool) => ({
    ...tool,
    async call(input, about) {
      const { id } = about
      if (!available || last || called.has(id) || finished.has(id)) unusable('Claude Code sent an unexpected tool call.')
      const call = { name: prefix + tool.name }
      called.set(id, call)
      const reply = premature(pending.get(id)?.received)
        ? { refused: 'Read the earlier tool results before submitting. Submit again after checking them.' }
        : await tool.call(input, about)
      about.signal.throwIfAborted()
      const refused = 'refused' in reply
      called.set(id, { ...call, refused })
      if (!refused) {
        accepted.push(id)
        if (tool.name === submission) acceptedSubmission = true
      }
      return reply
    },
  }))

  function receive(value: unknown) {
    const line = event.parse(value)
    if (last) unusable('Claude Code continued after its final answer.')
    if (line.type === 'system' && line.subtype === 'init') {
      if (available) unusable('Claude Code started a second session.')
      const info = init.parse(value)
      report.version = info.claude_code_version
      if (report.version.localeCompare('2.1.354', 'en', { numeric: true }) < 0) unusable('Claude Opus 5.6 needs Claude Code 2.1.354 or newer.')
      if (info.model !== model) unusable(wrongModel)
      if (info.apiKeySource && info.apiKeySource !== 'none') throw new ClaudeError('refused', 'Claude Code must use the signed-in account.')
      const listed = new Set(info.tools)
      const required = new Set(granted.keys())
      if (shape) required.add('StructuredOutput')
      if (listed.size !== info.tools.length || !required.isSubsetOf(listed) || !listed.isSubsetOf(required.add('EndConversation'))) {
        unusable('Claude Code has a different set of tools from the ones granted.')
      }
      available = listed
    }
    // The final result lists denials too, but a failed call ends the session before that arrives.
    if (line.type === 'system' && line.subtype === 'permission_denied') denied.add(denial.parse(value).tool_use_id)
    if (line.type === 'result') {
      last = end.parse(value)
      report.rounds = last.num_turns
      report.usage = last.usage
      checkError(error, apiError, line.error, line.api_error, last.terminal_reason, last.stop_reason, last.subtype)
      if (error || apiError || line.error || line.api_error || last.subtype !== 'success' || last.is_error || last.terminal_reason !== 'completed') {
        unusable('Claude Code could not complete the request.')
      }
      if (last.permission_denials?.length) unusable(notAllowed)
      for (const [name, { canonicalModel }] of Object.entries(last.modelUsage ?? {})) {
        if (name !== model || (canonicalModel && canonicalModel !== model)) unusable(wrongModel)
      }
    }
    if (line.type !== 'assistant' && line.type !== 'user') return
    if (line.error || line.api_error) {
      // API failures have a synthetic assistant message. The result gives the more specific reason.
      error = line.error
      apiError = line.api_error
      return
    }
    // Claude Code can lose the connection in the middle of an answer and go on by itself.
    if (line.type === 'assistant') error = apiError = undefined
    if (!available) unusable('Claude Code did not report its tools before answering.')
    const { message: { model: used, content } } = message.parse(value)
    if (line.type === 'assistant' && used !== model) unusable(wrongModel)
    for (const block of content) {
      if (block.type === 'tool_use') {
        const { id, name, input } = use.parse(block)
        if (line.type !== 'assistant' || pending.has(id) || finished.has(id) || !available.has(name)) unusable('Claude Code sent an unexpected tool call.')
        const received = requiredResults && name === prefix + submission ? new Set(finished) : undefined
        pending.set(id, { name, input, received })
      }
      if (block.type === 'tool_result') {
        const { tool_use_id: id, is_error: failed } = result.parse(block)
        const request = pending.get(id)
        if (line.type !== 'user' || !request) unusable('Claude Code sent an unexpected tool result.')
        pending.delete(id)
        finished.add(id)
        if (request.name === 'StructuredOutput') {
          submitted = failed ? undefined : request.input
          continue
        }
        const tool = granted.get(request.name)
        if (!tool) {
          if (failed) unusable('Claude Code could not end the conversation.')
          continue
        }
        const reply = called.get(id)
        // Bad input is refused by the server before it calls the tool.
        if (!reply && failed && !tool.input.safeParse(request.input).success) continue
        if (!reply && denied.has(id)) unusable(notAllowed)
        if (!reply || reply.name !== request.name || reply.refused !== failed) unusable(lost)
        // The server call can arrive before its event on stdout.
        if (!failed && premature(request.received)) unusable('Claude submitted before receiving the required tool results.')
        called.delete(id)
      }
    }
  }

  const limit = AbortSignal.timeout(Math.ceil(seconds * 1000))
  const over = AbortSignal.any([signal, limit])
  try {
    const args = [
      '-p', '--model', model, '--effort', 'medium', '--system-prompt', system, '--tools', '',
      '--strict-mcp-config', '--mcp-config', 'mcp.json', '--allowedTools', 'mcp__vostride', '--setting-sources', 'project',
      '--no-session-persistence', '--output-format', 'stream-json', '--verbose', '--max-turns', String(rounds),
    ]
    if (pictures?.length) {
      args.push('--input-format', 'stream-json')
      const content = [
        { type: 'text', text: request },
        ...pictures.map(({ mimeType, data }) => ({ type: 'image', source: { type: 'base64', media_type: mimeType, data } })),
      ]
      request = JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n'
    }
    if (shape) args.push('--json-schema', JSON.stringify(z.toJSONSchema(shape, { target: 'draft-7' })))
    await using served = await serveTools(observed, { seconds, signal: over })
    const code = await claude(served.folder, args, request, over, receive)
    over.throwIfAborted()
    checkError(error, apiError)
    if (served.lost.length || pending.size || called.size) unusable(lost)
    if (code !== 0) unusable('Claude Code ended unsuccessfully.')
    if (!available || !last) unusable('Claude Code gave no complete answer.')
    if (submission && !acceptedSubmission) unusable(`Claude Code finished without an accepted ${submission} call.`)
    if (tools.length && !accepted.length) unusable('No tool call was accepted.')
    if (!shape) return { ...report }
    const answer = shape.safeParse(last.structured_output)
    if (!answer.success || last.structured_output === undefined) unusable('The answer did not match the requested format.')
    if (!isDeepStrictEqual(submitted, last.structured_output)) unusable('Claude Code did not confirm the submitted answer.')
    return { ...report, answer: answer.data }
  } catch (failure) {
    signal.throwIfAborted()
    if (limit.aborted) return { ...report, reason: 'too long' as const, detail: 'Claude Code ran out of time.' }
    if (failure instanceof ClaudeError) return { ...report, reason: failure.reason, detail: failure.message }
    return { ...report, reason: 'unusable' as const, detail: 'Claude Code sent an invalid response.' }
  }
}
