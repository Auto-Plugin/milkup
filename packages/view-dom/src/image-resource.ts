export interface ResolvedImageResource {
  readonly url: string
  readonly mimeType: string
  readonly width: number
  readonly height: number
  /** The host may provide validated bytes while this lease remains active. */
  readonly clipboardBytes?: () => Uint8Array | undefined
  readonly dispose: () => void
}

export const bitmapMime = /^image\/(?:png|jpeg|webp|gif|bmp)$/

/** Both inline previews and the standalone viewer accept bitmap leases only.
 * SVG inputs must be rasterized by the host before reaching either surface. */
export function isBitmapResource(resource: ResolvedImageResource): boolean {
  return (
    !!resource &&
    /^blob:.+/.test(resource.url) &&
    bitmapMime.test(resource.mimeType) &&
    Number.isInteger(resource.width) &&
    Number.isInteger(resource.height) &&
    resource.width > 0 &&
    resource.height > 0 &&
    resource.width <= 16384 &&
    resource.height <= 16384 &&
    resource.width * resource.height <= 40_000_000
  )
}
