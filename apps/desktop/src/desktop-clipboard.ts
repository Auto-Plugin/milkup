import { createMarkdownClipboardPayload } from '@milkup/export'
import type { SourceRange } from '@milkup/markdown'
import { EditorView, getPreviewImageResource, type SourceDocumentView } from '@milkup/view-dom'
import { inlineImageDataUrl } from './inline-image'

export function desktopCopyPayload(
  editor: EditorView | SourceDocumentView,
  range: SourceRange,
  live: boolean,
): ReturnType<typeof createMarkdownClipboardPayload> | undefined {
  if (range.from === range.to) return undefined
  const source =
    editor instanceof EditorView
      ? {
          from: 0,
          text: editor.state.doc.text,
          blocks: editor.markdownParse.cache.root.children ?? [],
        }
      : editor.clipboardSource
  if (!source || range.from < source.from || range.to > source.from + source.text.length)
    return undefined
  const text = source.text.slice(range.from - source.from, range.to - source.from)
  if (!live) return { text }

  // A prefix ending after the delimiter (or mid-cell) may parse as a table by
  // itself. Use the editor's table boundaries, allowing omission of its final EOL.
  const tables: SourceRange[] = []
  for (const block of source.blocks) {
    if (block.type !== 'table' || block.to <= range.from || block.from >= range.to) continue
    const end = block.to - source.from
    let contentEnd = block.to
    if (source.text[end - 1] === '\n') contentEnd -= source.text[end - 2] === '\r' ? 2 : 1
    if (range.from >= contentEnd) continue
    if (range.from > block.from || range.to < contentEnd) return { text }
    tables.push({ from: block.from - range.from, to: Math.min(block.to, range.to) - range.from })
  }
  return createMarkdownClipboardPayload(text, true, tables, (url, image, remaining) => {
    const resource = getPreviewImageResource(
      editor.dom,
      range.from + image.from,
      range.from + image.to,
      url,
    )
    const data = resource?.clipboardBytes?.()
    if (!resource || !data) return
    return inlineImageDataUrl(
      {
        mimeType: resource.mimeType,
        width: resource.width,
        height: resource.height,
        data,
      },
      remaining,
    )
  })
}

/** Start the platform write in the menu gesture. Both blobs wait for the same
 * bounded read, including its ownership and cancellation checks. */
export function writeDesktopClipboardItem(text: Promise<string>, html?: string): Promise<void> {
  function deferredBlob(type: string, value?: string): Promise<Blob> {
    const blob = text.then((source) => new Blob([value ?? source], { type }))
    // The platform may reject the write before it consumes a representation.
    void blob.catch(() => undefined)
    return blob
  }
  const formats: Record<string, Promise<Blob>> = { 'text/plain': deferredBlob('text/plain') }
  if (
    html !== undefined &&
    (typeof ClipboardItem.supports !== 'function' || ClipboardItem.supports('text/html'))
  ) {
    formats['text/html'] = deferredBlob('text/html', html)
  }
  return navigator.clipboard.write([new ClipboardItem(formats)])
}
