import { InsufficientScopeError, SdkError, SdkErrorCode, SdkHttpError } from '@modelcontextprotocol/client'

// Its message can be shown. Any other error can contain a private schema, a server message or even the Authorization header.
export class Problem extends Error {}

export function reason(error: unknown): string | undefined {
  if (error instanceof Problem) return error.message
  if (error instanceof SdkHttpError) return `It answered with HTTP ${error.status}.`
  if (error instanceof InsufficientScopeError) return 'It answered with HTTP 403.'
  if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) return 'It did not answer in time.'
  // The SDK wraps what went wrong while it looks for the version.
  return Error.isError(error) ? reason(error.cause) : undefined
}
