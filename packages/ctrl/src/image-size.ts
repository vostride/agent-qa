const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const
const PNG_IHDR = [0x49, 0x48, 0x44, 0x52] as const
const UNKNOWN_SIZE = { width: 0, height: 0 } as const

export function wholePixelBound(maxSide: number): number | undefined {
  return Number.isFinite(maxSide) && maxSide >= 1 ? Math.floor(maxSide) : undefined
}

/**
 * Width and height from a PNG IHDR or a JPEG SOF header, so a snapshot frame has a size before
 * the viewer decodes it. Anything it cannot read — another format, a truncated header — answers
 * 0 by 0, and every read is bounded by the byte length.
 */
export function imageSizeOf(bytes: Uint8Array): { width: number; height: number } {
  if (startsWith(bytes, PNG_SIGNATURE, 0)) {
    if (bytes.byteLength < 24 || !startsWith(bytes, PNG_IHDR, 12)) return { ...UNKNOWN_SIZE }
    return { width: uint32At(bytes, 16), height: uint32At(bytes, 20) }
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) return jpegSizeOf(bytes)
  return { ...UNKNOWN_SIZE }
}

function jpegSizeOf(bytes: Uint8Array): { width: number; height: number } {
  let offset = 2
  while (offset + 1 < bytes.byteLength) {
    if (bytes[offset] !== 0xff) return { ...UNKNOWN_SIZE }
    const marker = bytes[offset + 1]
    if (marker === 0xff) {
      offset += 1
      continue
    }
    // Standalone markers carry no length: TEM, RST0-RST7 and a stray SOI.
    if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    // The size lives in a frame header, which always precedes the scan and the end of image.
    if (marker === 0xda || marker === 0xd9) return { ...UNKNOWN_SIZE }
    if (offset + 3 >= bytes.byteLength) return { ...UNKNOWN_SIZE }
    const length = uint16At(bytes, offset + 2)
    if (length < 2) return { ...UNKNOWN_SIZE }
    // SOF0-SOF15, minus DHT (C4), JPG (C8) and DAC (CC), which share the range.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (offset + 8 >= bytes.byteLength) return { ...UNKNOWN_SIZE }
      return { width: uint16At(bytes, offset + 7), height: uint16At(bytes, offset + 5) }
    }
    offset += 2 + length
  }
  return { ...UNKNOWN_SIZE }
}

function startsWith(bytes: Uint8Array, prefix: readonly number[], at: number): boolean {
  if (bytes.byteLength < at + prefix.length) return false
  return prefix.every((value, index) => bytes[at + index] === value)
}

function uint16At(bytes: Uint8Array, at: number): number {
  return bytes[at] * 0x100 + bytes[at + 1]
}

function uint32At(bytes: Uint8Array, at: number): number {
  return bytes[at] * 0x1000000 + bytes[at + 1] * 0x10000 + bytes[at + 2] * 0x100 + bytes[at + 3]
}
