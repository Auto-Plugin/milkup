import { EditorState, MemoryDocumentSource, MemoryTextDocument, Selection } from '@milkup/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EditorView, SourceDocumentView, type ViewMode } from '../index'

// Model the WebView's CSS hit test. No generated drag, pointer or key events.
const fixture = 'BEFORE\n\n\n\nAFTER'
const cleanup: Array<() => void> = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const dispose of cleanup.splice(0).reverse()) dispose()
})

function geometry(method: 'elementFromPoint' | 'caretPositionFromPoint', value: unknown) {
  const descriptor = Object.getOwnPropertyDescriptor(document, method)
  Object.defineProperty(document, method, { configurable: true, value })
  cleanup.push(() => {
    if (descriptor) Object.defineProperty(document, method, descriptor)
    else Reflect.deleteProperty(document, method)
  })
}

async function setup(windowed: boolean, mode: ViewMode = 'live', text = fixture) {
  const parent = document.createElement('main')
  const sidebar = document.createElement('button')
  parent.append(sidebar)
  document.body.append(parent)
  const doc = new MemoryTextDocument(text)
  const source = new MemoryDocumentSource({ documentId: 'drop', document: doc })
  const onEdit = vi.fn()
  const selection = Selection.cursor(text.length)
  const config = { parent, editable: true, mode }
  const view = windowed
    ? new SourceDocumentView({ ...config, source, onEdit, backgroundMarkdownWarmup: false })
    : new EditorView({ ...config, state: new EditorState({ doc, selection }) })
  cleanup.push(() => {
    view.destroy()
    parent.remove()
  })
  if (view instanceof SourceDocumentView) await view.revealSelection(doc.lineCount, selection)
  const line = (n: number) => view.contentDOM.querySelector<HTMLElement>('[data-line="' + n + '"]')!
  const hit = vi.fn<() => Element | null>(() => line(3))
  geometry('elementFromPoint', hit)
  sidebar.focus()
  const head = () => (view instanceof EditorView ? view.state.selection : view.selection).main.head
  return { parent, sidebar, view, source, onEdit, line, hit, head }
}

for (const windowed of [false, true]) {
  describe(windowed ? 'windowed image drop coordinates' : 'image drop coordinates', () => {
    it.each(['source', 'live'] as const)(
      'hits the middle empty row without editing in %s',
      async (mode) => {
        const { parent, sidebar, view, source, onEdit, hit, head } = await setup(windowed, mode)
        const revision = view.selectionRevision
        const read = vi.spyOn(source, 'readLineWindow')
        const before = parent.innerHTML
        expect(head()).toBe(15)
        expect(view.imageDropPositionAt(571.25, 102.5)).toBe(8)
        expect(hit).toHaveBeenCalledWith(571.25, 102.5)
        expect(parent.innerHTML).toBe(before)
        expect(document.activeElement).toBe(sidebar)
        expect(view.selectionRevision).toBe(revision)
        expect(read).not.toHaveBeenCalled()
        expect(view.placeImageDrop(571.25, 102.5)).toEqual({ anchor: 8, head: 8 })
        expect(head()).toBe(8)
        expect(document.activeElement).toBe(view.inputDOM)
        expect(onEdit).not.toHaveBeenCalled()
        if (view instanceof EditorView) expect(view.state.doc.text).toBe(fixture)
      },
    )

    it('preserves CRLF offsets and snaps to a complete grapheme', async () => {
      const { view, line, hit } = await setup(windowed, 'live', 'start\r\n汉😀字')
      const row = line(2)
      const offsetNode = document.createTreeWalker(row, NodeFilter.SHOW_TEXT).nextNode()
      expect(offsetNode?.textContent).toBe('汉😀字')
      hit.mockReturnValue(row)
      geometry('caretPositionFromPoint', () => ({ offsetNode, offset: 2 }))
      expect(view.placeImageDrop(40, 55)).toEqual({ anchor: 8, head: 8 })
    })

    it('rechecks the topmost hit and rejects covered rows, controls and foreign surfaces', async () => {
      const { parent, sidebar, view, hit, head, line } = await setup(windowed)
      const row = line(3)
      const control = document.createElement('button')
      row.append(control)
      const dialog = document.createElement('dialog')
      const overlay = document.createElement('section')
      const modal = document.createElement('div')
      modal.setAttribute('aria-modal', 'true')
      overlay.append(modal)
      overlay.hidden = true
      parent.append(dialog, overlay)
      expect(view.imageDropPositionAt(100, 80)).toBe(8)
      for (const target of [sidebar, control, view.inputDOM, dialog, null]) {
        hit.mockReturnValue(target)
        expect(view.placeImageDrop(100, 80)).toBeUndefined()
      }
      hit.mockReturnValue(row)
      dialog.open = true
      expect(view.placeImageDrop(100, 80)).toBeUndefined()
      dialog.open = false
      overlay.hidden = false
      expect(view.placeImageDrop(100, 80)).toBeUndefined()
      overlay.hidden = true
      view.dom.setAttribute('inert', '')
      expect(view.placeImageDrop(100, 80)).toBeUndefined()
      expect(head()).toBe(15)
      expect(document.activeElement).toBe(sidebar)
    })

    it('rejects invalid coordinates, composition, read-only, preview and retired views', async () => {
      const { view, sidebar, hit, head } = await setup(windowed)
      for (const value of [NaN, Infinity, -1]) {
        expect(view.imageDropPositionAt(value, 25)).toBeUndefined()
        expect(view.placeImageDrop(20, value)).toBeUndefined()
      }
      expect(hit).not.toHaveBeenCalled()
      const composing = vi.spyOn(view, 'isComposing', 'get').mockReturnValue(true)
      expect(view.placeImageDrop(40, 50)).toBeUndefined()
      composing.mockRestore()
      if (view instanceof SourceDocumentView) {
        const pending = vi.spyOn(view, 'hasPendingComposition', 'get').mockReturnValue(true)
        expect(view.placeImageDrop(40, 50)).toBeUndefined()
        pending.mockRestore()
      }
      view.setEditable(false)
      expect(view.placeImageDrop(40, 50)).toBeUndefined()
      view.setEditable(true)
      view.setMode('preview')
      expect(view.placeImageDrop(40, 50)).toBeUndefined()
      expect(head()).toBe(15)
      view.destroy()
      expect(view.placeImageDrop(40, 50)).toBeUndefined()
      expect(document.activeElement).toBe(sidebar)
    })
  })
}

it('does not report success or move focus after the host declines the selection', async () => {
  const parent = document.createElement('main')
  document.body.append(parent)
  const dispatch = vi.fn()
  const view = new EditorView({
    parent,
    state: new EditorState({ doc: new MemoryTextDocument(fixture) }),
    dispatch,
  })
  cleanup.push(() => {
    view.destroy()
    parent.remove()
  })
  geometry('elementFromPoint', () => view.contentDOM.querySelector('[data-line="3"]'))
  expect(view.placeImageDrop(80, 80)).toBeUndefined()
  expect(dispatch).toHaveBeenCalledOnce()
  expect(document.activeElement).not.toBe(view.inputDOM)
})

it('ignores stale source rows when a window is replaced before the new render commits', async () => {
  const { view, sidebar } = await setup(true)
  if (!(view instanceof SourceDocumentView)) throw new Error('Expected windowed view')
  expect(view.imageDropPositionAt(80, 80)).toBe(8)
  view.updateSource(new MemoryDocumentSource({ documentId: 'other', text: 'new' }))
  expect(view.placeImageDrop(80, 80)).toBeUndefined()
  expect(document.activeElement).toBe(sidebar)
})
