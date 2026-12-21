// The citation builder and search share the parts of a source and the mark a quote cannot hold.

export const SOURCE_PART_MARK = '\u001f'

export interface SourcePart {
  text: string
  // Zero-based place in the record's reads, independent of the action's index.
  read?: number
}
