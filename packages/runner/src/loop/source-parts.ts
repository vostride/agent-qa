// The citation builder and search share the boundary between parts of one source.

export const SOURCE_PART_MARK = '\u001f'

// The search folds whitespace, including the line breaks, but preserves the unit separator.
export const SOURCE_PART_SEPARATOR = `\n${SOURCE_PART_MARK}\n`
