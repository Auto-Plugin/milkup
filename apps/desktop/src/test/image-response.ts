/** Fixture for the native image reply. Invalid values are intentional in rejection tests. */
export function imageResponse({
  mimeType = 'image/png',
  width = 1,
  height = 1,
  data = Uint8Array.of(1, 2, 3),
}: {
  mimeType?: string
  width?: number
  height?: number
  data?: Uint8Array
} = {}): ArrayBuffer {
  const formats = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp']
  const frame = new Uint8Array(data.length + 16)
  frame.set(data)
  frame.set([77, 73, 1, formats.indexOf(mimeType) + 1], data.length)
  const trailer = new DataView(frame.buffer, data.length)
  trailer.setUint32(4, width, true)
  trailer.setUint32(8, height, true)
  trailer.setUint32(12, data.length, true)
  return frame.buffer
}
