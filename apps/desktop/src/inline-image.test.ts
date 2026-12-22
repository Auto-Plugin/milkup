import { expect, it } from 'vitest'
import { decodeImageResponse, inlineImageDataUrl, maxImageBytes } from './inline-image'
import { imageResponse } from './test/image-response'

it.each(['png', 'jpeg', 'webp', 'gif', 'bmp'])(
  'borrows only the %s payload from a raw Tauri response',
  (type) => {
    const data = Uint8Array.from({ length: 65536 }, (_, i) => i & 255)
    const mimeType = 'image/' + type
    const frame = imageResponse({ mimeType, width: 640, height: 480, data })
    const decoded = decodeImageResponse(frame)!
    expect(decoded).toMatchObject({ mimeType, width: 640, height: 480 })
    expect(decoded.data.buffer).toBe(frame)
    expect(decoded.data.byteLength).toBe(data.length)
    expect(decoded.data.every((value, index) => value === data[index])).toBe(true)
    const encoded = inlineImageDataUrl(decoded, 90000)!
    expect(encoded).toBe('data:' + mimeType + ';base64,' + Buffer.from(data).toString('base64'))
    expect(() => inlineImageDataUrl(decoded, encoded.length - 1)).toThrow(RangeError)
  },
)

it('reads the exact native trailer for a multibyte length and dimensions', () => {
  const bytes = new Uint8Array(65536 + 16)
  bytes.set([77, 73, 1, 5, 128, 2, 0, 0, 224, 1, 0, 0, 0, 0, 1, 0], 65536)
  expect(decodeImageResponse(bytes.buffer)).toMatchObject({
    mimeType: 'image/bmp',
    width: 640,
    height: 480,
  })
})

it('rejects wrong transport types, damaged trailers, unsupported formats and unsafe dimensions', () => {
  const valid = imageResponse()
  for (const invalid of [
    null,
    undefined,
    [1, 2, 3],
    new Uint8Array(valid),
    { data: [1, 2, 3], mimeType: 'image/png', width: 1, height: 1 },
    new ArrayBuffer(16),
    valid.slice(1),
    valid.slice(0, -1),
    new Uint8Array(valid.byteLength + 1).buffer,
    imageResponse({ mimeType: 'image/svg+xml' }),
    imageResponse({ width: 0 }),
    imageResponse({ height: 0 }),
    imageResponse({ width: 16385 }),
    imageResponse({ height: 16385 }),
    imageResponse({ width: 8000, height: 5001 }),
    imageResponse({ data: new Uint8Array(0) }),
    new ArrayBuffer(maxImageBytes + 17),
  ])
    expect(decodeImageResponse(invalid)).toBeUndefined()
  for (const byte of [0, 1, 2, 3, 12, 13, 14, 15]) {
    const corrupted = new Uint8Array(valid.slice(0))
    corrupted[3 + byte] = 255
    expect(decodeImageResponse(corrupted.buffer)).toBeUndefined()
  }
})

it('accepts the exact encoded-byte and pixel caps', () => {
  const frame = new ArrayBuffer(maxImageBytes + 16)
  new Uint8Array(frame, maxImageBytes).set([77, 73, 1, 1, 64, 31, 0, 0, 136, 19, 0, 0, 0, 0, 0, 1])
  const decoded = decodeImageResponse(frame)!
  expect(decoded.width * decoded.height).toBe(40_000_000)
  expect(decoded.data.byteLength).toBe(maxImageBytes)
  expect(decoded.data.buffer).toBe(frame)
})
