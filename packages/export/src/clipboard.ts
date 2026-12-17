import { parseMarkdown, type SourceRange } from '@milkup/markdown'
import { embeddedImage } from './inline-attributes'
import { renderMarkdownDocumentHtml } from './markdown-html'
import { STATIC_EXPORT_LIMITS } from './static-html'

/** Preserve the exact Markdown while enriching complete tables and loaded images. */
export function createMarkdownClipboardPayload(
  source: string,
  rich: boolean,
  /** Complete table ranges in selection-relative coordinates, when the editor
   * has document context for this copy. */
  selectedTables?: readonly SourceRange[],
  /** Synchronous host lookup of an existing preview in selection-relative coordinates. */
  resolveImage?: (url: string, range: SourceRange, remainingBytes: number) => string | undefined,
): Readonly<{ text: string; html?: string }> {
  const plain = { text: source }
  if (!rich || source.length > STATIC_EXPORT_LIMITS.sourceUtf16) return plain
  const hasImages = !!resolveImage && source.includes('![')
  if (!hasImages && (!source.includes('|') || selectedTables?.length === 0)) return plain
  const tables = source.includes('|')
    ? (parseMarkdown(source).root.children?.filter((node) => node.type === 'table') ?? [])
    : []
  if (!tables.length && !hasImages) return plain
  if (
    selectedTables &&
    (tables.length !== selectedTables.length ||
      tables.some((table, index) => {
        const expected = selectedTables[index]
        return !expected || table.from !== expected.from || table.to !== expected.to
      }))
  ) {
    return plain
  }
  let encodedBytes = 0
  let imageCount = 0
  let overBudget = false
  const html = renderMarkdownDocumentHtml(source, {
    resolveUrl: (url, kind, range) => {
      if (kind === 'image') {
        if (!url || !range || !resolveImage || overBudget) return ''
        if (++imageCount > STATIC_EXPORT_LIMITS.imageReferences) {
          overBudget = true
          return ''
        }
        const remaining = STATIC_EXPORT_LIMITS.imageBytes - encodedBytes
        try {
          const data = resolveImage(url, range, remaining)
          if (!data) return ''
          if (data.length > remaining) {
            overBudget = true
            return ''
          }
          if (!embeddedImage(data)) return ''
          encodedBytes += data.length
          return data
        } catch (error) {
          if (error instanceof RangeError) overBudget = true
          return ''
        }
      }
      const compact = url.replace(/[\u0000-\u0020\u007f]/g, '')
      const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(compact)?.[1]?.toLowerCase()
      return scheme && !['http', 'https', 'mailto', 'tel'].includes(scheme) ? '' : url
    },
  }).replaceAll('<table>', '<table border="1" style="border-collapse:collapse">')
  if (overBudget || (!tables.length && !encodedBytes)) return plain
  if (new TextEncoder().encode(html).byteLength > STATIC_EXPORT_LIMITS.htmlBytes) return plain
  return { text: source, html }
}
