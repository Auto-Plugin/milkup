import { beforeEach, expect, it, vi } from 'vitest'
import { EditorView, getPreviewImageResource, type SourceDocumentView } from '@milkup/view-dom'
import { desktopCopyPayload } from './desktop-clipboard'

// Only the pure payload path is exercised. No system clipboard or browser is involved.
vi.mock('@milkup/view-dom', () => ({
  EditorView: class {},
  getPreviewImageResource: vi.fn(),
}))

const lookup = vi.mocked(getPreviewImageResource)
const gif = Uint8Array.of(71, 73, 70, 56, 57, 97)
function preview() {
  return {
    url: 'blob:private-preview',
    mimeType: 'image/gif',
    width: 1,
    height: 1,
    clipboardBytes: vi.fn(() => gif),
    dispose: vi.fn(),
  }
}
function windowed(text: string, from: number, table = false): SourceDocumentView {
  return {
    dom: {},
    clipboardSource: {
      from,
      text,
      blocks: table ? [{ type: 'table', from, to: from + text.length }] : [],
    },
  } as unknown as SourceDocumentView
}
beforeEach(() => {
  lookup.mockReset()
})

it('borrows only the exact absolute image range in a committed UTF-16 source window', () => {
  const prefix = '前😀\r\n'
  const image = '![封面](<图/封面 (1).gif> "说明")'
  const selected = `[${image}](https://example.invalid/ "链接")`
  const editor = windowed(prefix + selected + '\r\n尾', 4096)
  const start = 4096 + prefix.length
  const resource = preview()
  lookup.mockReturnValue(resource)
  const payload = desktopCopyPayload(editor, { from: start, to: start + selected.length }, true)
  expect(lookup).toHaveBeenCalledWith(
    editor.dom,
    start + 1,
    start + 1 + image.length,
    '图/封面 (1).gif',
  )
  expect(resource.clipboardBytes).toHaveBeenCalledTimes(1)
  expect(resource.dispose).not.toHaveBeenCalled()
  expect(payload?.text).toBe(selected)
  expect(payload?.html).toContain(
    '<img src="data:image/gif;base64,R0lGODlh" alt="封面" title="说明">',
  )
  expect(payload?.html).not.toContain('blob:')
})

it('keeps the original encoded bytes across complete triples and chunk boundaries', () => {
  const text = '![截图](shot.png)'
  const editor = Object.assign(Object.create(EditorView.prototype), {
    dom: {},
    state: { doc: { text } },
    markdownParse: { cache: { root: { children: [] } } },
  })
  const bytes = Uint8Array.from({ length: 24577 }, (_, index) => index & 255)
  lookup.mockReturnValue({ ...preview(), mimeType: 'image/png', clipboardBytes: () => bytes })
  const payload = desktopCopyPayload(editor, { from: 0, to: text.length }, true)
  expect(payload?.html).toContain('data:image/png;base64,' + btoa(String.fromCharCode(...bytes)))
  expect(payload?.text).toBe(text)
})

it('keeps exact source for missing, revoked or invalid previews', () => {
  const text = '![图](https://example.invalid/pic.gif)'
  const editor = windowed(text, 0)
  const range = { from: 0, to: text.length }
  lookup
    .mockReturnValueOnce(undefined)
    .mockReturnValueOnce({ ...preview(), clipboardBytes: () => undefined })
    .mockReturnValueOnce({ ...preview(), width: 20000 })
    .mockReturnValueOnce({ ...preview(), mimeType: 'image/svg+xml' })
  for (let i = 0; i < 4; i++) expect(desktopCopyPayload(editor, range, true)).toEqual({ text })
  expect(lookup).toHaveBeenCalledTimes(4)
})

it('does not borrow a preview for source mode, partial ranges or incomplete tables', () => {
  const text = '| 封面 | 内容 |\r\n| --- | --- |\r\n| ![图](one.gif) | 内容 |\r\n'
  const editor = windowed(text, 0, true)
  lookup.mockReturnValue(preview())
  const full = { from: 0, to: text.length }
  expect(desktopCopyPayload(editor, full, false)).toEqual({ text })
  expect(desktopCopyPayload(editor, { ...full, to: text.length + 1 }, true)).toBeUndefined()
  const partial = text.slice(0, text.indexOf('one.gif)') + 8)
  expect(desktopCopyPayload(editor, { from: 0, to: partial.length }, true)).toEqual({
    text: partial,
  })
  expect(lookup).not.toHaveBeenCalled()
  const copied = desktopCopyPayload(editor, { from: 0, to: text.length - 2 }, true)
  expect(copied?.text).toBe(text.slice(0, -2))
  expect(copied?.html).toContain('<table border="1"')
  expect(copied?.html).toContain('<img src="data:image/gif;base64,R0lGODlh"')
})
