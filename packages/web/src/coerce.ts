// Narrowers for what a page function returns: the page is not trusted, so each returns
// undefined for a value of another shape.

export function coerceBounds(
  value: unknown,
): { x: number; y: number; width: number; height: number } | undefined {
  if (!value || typeof value !== 'object') return undefined
  const v = value as Record<string, unknown>
  const x = v.x, y = v.y, width = v.width, height = v.height
  if (
    typeof x === 'number' && Number.isFinite(x) &&
    typeof y === 'number' && Number.isFinite(y) &&
    typeof width === 'number' && Number.isFinite(width) &&
    typeof height === 'number' && Number.isFinite(height)
  ) {
    return { x, y, width, height }
  }
  return undefined
}

export function coerceString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

// A value read from a field, where the empty string is a value.
export function coerceText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function coerceBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

// An attribute as the page has it, null when the element does not carry it.
export function coerceAttribute(value: unknown): string | null | undefined {
  return typeof value === 'string' || value === null ? value : undefined
}

export function coerceStrings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const strings: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') return undefined
    strings.push(item)
  }
  return strings
}

export function coerceSelectedOptions(
  value: unknown,
): { label: string; value: string }[] | undefined {
  if (!Array.isArray(value)) return undefined
  const options: { label: string; value: string }[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) return undefined
    const label: unknown = Reflect.get(item, 'label')
    const optionValue: unknown = Reflect.get(item, 'value')
    if (typeof label !== 'string' || typeof optionValue !== 'string') return undefined
    options.push({ label, value: optionValue })
  }
  return options
}
