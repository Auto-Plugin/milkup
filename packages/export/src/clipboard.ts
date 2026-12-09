import { parseMarkdown, type SourceRange } from '@milkup/markdown'
import { renderMarkdownDocumentHtml } from './markdown-html'

/** Keep Markdown byte-for-byte for plain destinations; enrich valid live tables. */
export function createMarkdownClipboardPayload(
  source: string,
  richTables: boolean,
  /** Complete table ranges in selection-relative coordinates, when the editor
   * has document context for this copy. */
  selectedTables?: readonly SourceRange[],
): Readonly<{ text: string; html?: string }> {
  if (!richTables) return { text: source }
  const tables = parseMarkdown(source).root.children?.filter((node) => node.type === 'table') ?? []
  if (!tables.length) return { text: source }
  if (
    selectedTables &&
    (tables.length !== selectedTables.length ||
      tables.some((table, index) => {
        const expected = selectedTables[index]
        return !expected || table.from !== expected.from || table.to !== expected.to
      }))
  ) {
    return { text: source }
  }
  const html = renderMarkdownDocumentHtml(source, {
    resolveUrl: (url) => {
      const compact = url.replace(/[\u0000-\u0020\u007f]/g, '')
      const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(compact)?.[1]?.toLowerCase()
      return scheme && !['http', 'https', 'mailto', 'tel'].includes(scheme) ? '' : url
    },
  }).replaceAll('<table>', '<table border="1" style="border-collapse:collapse">')
  return { text: source, html }
}
