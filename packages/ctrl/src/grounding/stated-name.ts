// A stated name has a second spelling only when it is a JSON string body with escapes.

export function decodedStatedName(stated: string): string | undefined {
  if (!stated.includes('\\')) return undefined
  try {
    const decoded: unknown = JSON.parse(`"${stated}"`)
    return typeof decoded === 'string' && decoded !== stated ? decoded : undefined
  } catch {
    return undefined
  }
}
