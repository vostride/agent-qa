// A decoded JSON string body is a second spelling only if the caller's key is nonempty.

export function decodedStatedName(
  stated: string,
  keyOf: (name: string) => string,
): string | undefined {
  if (!stated.includes('\\')) return undefined
  let decoded: unknown
  try {
    decoded = JSON.parse(`"${stated}"`)
  } catch {
    return undefined
  }
  if (typeof decoded !== 'string' || decoded === stated || keyOf(decoded) === '') return undefined
  return decoded
}
