const imageTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp']
export const maxImageBytes = 16 * 1024 * 1024

export interface InlineImage {
  readonly mimeType: string
  readonly width: number
  readonly height: number
  readonly data: Uint8Array
}

function validInlineImage(image: InlineImage): boolean {
  return (
    imageTypes.includes(image.mimeType) &&
    Number.isInteger(image.width) &&
    Number.isInteger(image.height) &&
    image.width > 0 &&
    image.height > 0 &&
    image.width <= 16384 &&
    image.height <= 16384 &&
    image.width * image.height <= 40_000_000 &&
    image.data instanceof Uint8Array &&
    image.data.length > 0 &&
    image.data.length <= maxImageBytes
  )
}

/** Read the fixed trailer from resources/image_response.rs without copying the image. */
export function decodeImageResponse(value: unknown) {
  if (!(value instanceof ArrayBuffer)) return
  const size = value.byteLength - 16
  if (size <= 0 || size > maxImageBytes) return
  const trailer = new DataView(value, size)
  if (
    trailer.getUint16(0) !== 0x4d49 ||
    trailer.getUint8(2) !== 1 ||
    trailer.getUint32(12, true) !== size
  )
    return
  const mimeType = imageTypes[trailer.getUint8(3) - 1]
  if (!mimeType) return
  const image = {
    mimeType,
    width: trailer.getUint32(4, true),
    height: trailer.getUint32(8, true),
    data: new Uint8Array(value, 0, size),
  }
  return validInlineImage(image) ? image : undefined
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
    encoded += btoa(String.fromCharCode(...image.data.subarray(i, i + batch)))
  return encoded
}
