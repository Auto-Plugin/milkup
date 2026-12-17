const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp'])

export interface InlineImage {
  readonly mimeType: string
  readonly width: number
  readonly height: number
  readonly data: number[] | Uint8Array
}

export function validInlineImage(image: InlineImage): boolean {
  if (
    !image ||
    !imageTypes.has(image.mimeType) ||
    !Number.isInteger(image.width) ||
    !Number.isInteger(image.height) ||
    image.width <= 0 ||
    image.height <= 0 ||
    image.width > 16384 ||
    image.height > 16384 ||
    image.width * image.height > 40_000_000 ||
    !(Array.isArray(image.data) || image.data instanceof Uint8Array) ||
    !image.data.length
  )
    return false
  if (image.data.length > 16 * 1024 * 1024) return false
  if (Array.isArray(image.data)) {
    for (const byte of image.data)
      if (!Number.isInteger(byte) || byte < 0 || byte > 255) return false
  }
  return true
}

/** Encode already decoded host resources without changing their image format. */
export function inlineImageDataUrl(image: InlineImage, remainingBytes: number): string | undefined {
  if (!validInlineImage(image)) return
  const prefix = `data:${image.mimeType};base64,`
  const size = prefix.length + Math.ceil(image.data.length / 3) * 4
  if (size > remainingBytes) throw new RangeError('Embedded image byte limit exceeded')
  // Complete triples per batch avoid intermediate padding and a full binary string.
  const batch = 3 * 4096
  let encoded = prefix
  for (let i = 0; i < image.data.length; i += batch)
    encoded += btoa(String.fromCharCode(...image.data.slice(i, i + batch)))
  return encoded
}
