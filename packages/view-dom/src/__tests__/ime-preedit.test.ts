import {
  ChangeSet,
  EditorState,
  MemoryDocumentSource,
  MemoryTextDocument,
  Selection,
} from '@milkup/core'
import { afterEach, expect, it } from 'vitest'
import { EditorView } from '../editor-view'
import { SourceDocumentView, type SourceDocumentEdit } from '../source-document-view'

const views: Array<EditorView | SourceDocumentView> = []
afterEach(() => {
  views.splice(0).forEach((view) => view.destroy())
  document.body.replaceChildren()
})

async function setup(
  kind: 'ordinary' | 'windowed',
  mode: 'source' | 'live',
  text: string,
  selection: Selection,
) {
  let state = new EditorState({ doc: new MemoryTextDocument(text), selection })
  const edits: SourceDocumentEdit[] = []
  const source = () =>
    new MemoryDocumentSource({
      documentId: 'ime-preedit',
      document: state.doc,
      version: edits.length,
    })
  const view =
    kind === 'ordinary'
      ? new EditorView({ parent: document.body, mode, state })
      : new SourceDocumentView({
          parent: document.body,
          source: source(),
          mode,
          editable: true,
          backgroundMarkdownWarmup: false,
          onEdit(edit) {
            edits.push(edit)
            state = state.applyTransaction({
              changes: ChangeSet.replace(edit.from, edit.to, edit.insert),
              ...(edit.selectionAfter ? { selection: edit.selectionAfter } : {}),
              ...(edit.historyGroup ? { historyGroup: edit.historyGroup } : {}),
            })
            ;(view as SourceDocumentView).updateSource(source())
          },
          virtualViewport: { enabled: true, viewportHeight: 120, overscanLines: 6 },
        })
  views.push(view)
  if (view instanceof SourceDocumentView)
    await view.revealSelection(state.doc.lineAt(selection.main.head).number, selection)
  const flush = async () => {
    if (view instanceof SourceDocumentView) await view.flushPendingEdits()
  }
  const current = () => (view instanceof EditorView ? view.state : state)
  return { view, edits, flush, current }
}

for (const kind of ['ordinary', 'windowed'] as const)
  for (const blurOrder of ['before-end', 'after-end'] as const)
    for (const outcome of ['commit', 'cancel'] as const)
      it(`${kind} ${blurOrder} ${outcome} handles late final input notifications exactly once`, async () => {
        const text = '原😀文\r\nnext'
        const s = await setup(kind, 'live', text, Selection.range(4, 0))
        const input = s.view.inputDOM
        const before = s.current()
        const other = document.createElement('button')
        document.body.append(other)
        input.focus()
        input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
        input.value = 'ni'
        input.dispatchEvent(
          new CompositionEvent('compositionupdate', { data: 'ni', bubbles: true }),
        )
        input.dispatchEvent(
          new InputEvent('input', {
            data: 'ni',
            inputType: 'insertCompositionText',
            isComposing: true,
            bubbles: true,
          }),
        )
        if (blurOrder === 'before-end') {
          other.focus()
          expect(document.activeElement).toBe(other)
          expect(s.current()).toBe(before)
          expect(s.view.isComposing).toBe(true)
        }

        const final = outcome === 'commit' ? '你' : ''
        input.value = final
        input.dispatchEvent(new CompositionEvent('compositionend', { data: final, bubbles: true }))
        if (blurOrder === 'after-end') other.focus()
        // The end handler owns the commit and clears the native proxy. A final
        // input notification reports that same mutation; it does not replay it.
        const notifyFinalInput = () =>
          input.dispatchEvent(
            new InputEvent('input', {
              data: final,
              inputType: 'insertText',
              bubbles: true,
            }),
          )
        notifyFinalInput()
        await s.flush()
        notifyFinalInput()
        await s.flush()

        const expected = outcome === 'commit' ? '你\r\nnext' : text
        expect(s.current().doc.text).toBe(expected)
        expect(s.current().undo().doc.text).toBe(text)
        if (outcome === 'cancel') expect(s.current()).toBe(before)
        if (kind === 'windowed') expect(s.edits).toHaveLength(outcome === 'commit' ? 1 : 0)
        expect(s.view.isComposing).toBe(false)
        expect(s.view.cursorLayerDOM.querySelector('.milkup-composition')).toBeNull()
        expect(s.view.inputDOM).toBe(input)
        expect(input.value).toBe('')
        expect(document.activeElement).toBe(other)

        // Refocusing and committing the same character is a new transaction,
        // not a duplicate of the previous composition or a cancelled preedit.
        input.focus()
        input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
        input.value = 'ni'
        input.dispatchEvent(
          new CompositionEvent('compositionupdate', { data: 'ni', bubbles: true }),
        )
        input.value = '你'
        input.dispatchEvent(new CompositionEvent('compositionend', { data: '你', bubbles: true }))
        notifyFinalInput()
        await s.flush()
        const next = outcome === 'commit' ? '你你\r\nnext' : '你\r\nnext'
        expect(s.current().doc.text).toBe(next)
        expect(s.current().undo().doc.text).toBe(expected)
        expect(s.current().undo().redo().doc.text).toBe(next)
        expect(document.activeElement).toBe(input)
      })
for (const kind of ['ordinary', 'windowed'] as const)
  for (const mode of ['source', 'live'] as const) {
    for (const context of ['paragraph', 'code'] as const)
      it(`${kind} ${mode} ${context} displays preedit without editing or replacing its native input`, async () => {
        const text = context === 'code' ? '```js\r\n// 原😀文\r\n```' : '原😀文\r\nnext'
        const position = text.indexOf('原')
        const s = await setup(kind, mode, text, Selection.cursor(position))
        const input = s.view.inputDOM
        input.focus()
        const selection = s.current().selection
        const history = s.current().history
        const revision = s.view.selectionRevision
        const anchor = { left: input.style.left, top: input.style.top, height: input.style.height }
        s.view.dom.style.backgroundColor = 'rgb(18, 24, 30)'
        const line = s.view.contentDOM.querySelector<HTMLElement>(
          `.milkup-line[data-line="${s.current().doc.lineAt(position).number}"]`,
        )!
        line.style.backgroundColor = 'rgba(220, 230, 240, 0.25)'
        line.style.fontSize = '19px'
        line.style.fontFamily = 'monospace'
        const overlay = () =>
          s.view.cursorLayerDOM.querySelector<HTMLElement>('.milkup-composition')
        input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
        for (const candidate of ['n', 'ni', 'n', '', 'ni']) {
          input.value = candidate
          input.dispatchEvent(
            new CompositionEvent('compositionupdate', { data: candidate, bubbles: true }),
          )
          input.dispatchEvent(
            new InputEvent('input', { data: candidate, isComposing: true, bubbles: true }),
          )
          await s.flush()
          if (candidate) {
            expect(overlay()?.textContent).toBe(candidate)
            const cursor = s.view.cursorLayerDOM.querySelector<HTMLElement>('.milkup-cursor')!
            expect(overlay()?.style.left).toBe(cursor.style.left)
            expect(overlay()?.style.top).toBe(cursor.style.top)
            expect(overlay()?.style.minHeight).toBe(cursor.style.height)
            expect(overlay()?.style.backgroundColor).toBe('rgb(18, 24, 30)')
            expect(overlay()?.style.fontSize).toBe('19px')
            expect(overlay()?.style.fontFamily).toBe('monospace')
          } else expect(overlay()).toBeNull()
          expect(s.current().doc.text).toBe(text)
          expect(s.current().selection).toBe(selection)
          expect(s.current().history).toBe(history)
          expect(s.view.selectionRevision).toBe(revision)
          expect(s.edits).toHaveLength(0)
          expect(s.view.inputDOM).toBe(input)
          expect(document.activeElement).toBe(input)
          expect({
            left: input.style.left,
            top: input.style.top,
            height: input.style.height,
          }).toEqual(anchor)
        }
        for (const key of ['Backspace', 'ArrowLeft', 'Enter'])
          input.dispatchEvent(
            new KeyboardEvent('keydown', { key, isComposing: true, bubbles: true }),
          )
        await s.view.refreshLayout()
        expect(overlay()?.textContent).toBe('ni')
        expect(input.value).toBe('ni')
        expect(s.view.inputDOM).toBe(input)
        expect(s.current().doc.text).toBe(text)
        input.dispatchEvent(new CompositionEvent('compositionend', { data: '你', bubbles: true }))
        await s.flush()
        const committed = text.slice(0, position) + '你' + text.slice(position)
        expect(s.current().doc.text).toBe(committed)
        expect(s.current().selection.main.head).toBe(position + 1)
        expect(s.current().undo().doc.text).toBe(text)
        expect(s.current().undo().redo().doc.text).toBe(committed)
        expect(s.view.isComposing).toBe(false)
        expect(overlay()).toBeNull()
        expect(input.value).toBe('')
        if (kind === 'windowed') expect(s.edits).toHaveLength(1)
      })

    it(`${kind} ${mode} clears cancelled preedit and retains the exact Unicode selection/history`, async () => {
      const text = '原😀文\r\nnext'
      const s = await setup(kind, mode, text, Selection.range(4, 0))
      const input = s.view.inputDOM
      const before = s.current()
      input.focus()
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      input.value = 'zhong'
      input.dispatchEvent(
        new CompositionEvent('compositionupdate', { data: 'zhong', bubbles: true }),
      )
      expect(s.view.cursorLayerDOM.querySelector('.milkup-composition')?.textContent).toBe('zhong')
      input.dispatchEvent(new CompositionEvent('compositionend', { data: '', bubbles: true }))
      await s.flush()
      expect(s.view.cursorLayerDOM.querySelector('.milkup-composition')).toBeNull()
      expect(s.current()).toBe(before)
      expect(s.edits).toHaveLength(0)
      expect(s.view.isComposing).toBe(false)
      expect(input.value).toBe('')
      expect(document.activeElement).toBe(input)
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'X', bubbles: true }))
      await s.flush()
      expect(s.current().doc.text).toBe('X\r\nnext')
      expect(s.current().undo().doc.text).toBe(text)
    })
  }

for (const kind of ['ordinary', 'windowed'] as const)
  it.each(['historyUndo', 'historyRedo'])(
    `${kind} discards native proxy %s after cancellation`,
    async (inputType) => {
      const s = await setup(kind, 'live', 'ab', Selection.cursor(1))
      const input = s.view.inputDOM
      input.dispatchEvent(new CompositionEvent('compositionstart'))
      input.dispatchEvent(new CompositionEvent('compositionend', { data: '你' }))
      await s.flush()
      const committed = s.current()
      expect(committed.doc.text).toBe('a你b')
      input.dispatchEvent(new CompositionEvent('compositionstart'))
      input.dispatchEvent(new CompositionEvent('compositionupdate', { data: 'q' }))
      input.dispatchEvent(new CompositionEvent('compositionend', { data: '' }))
      input.value = 'q'
      input.dispatchEvent(new InputEvent('input', { inputType }))
      await s.flush()
      expect(input.value).toBe('')
      expect(s.current()).toBe(committed)
      expect(s.current().undo().doc.text).toBe('ab')
      if (kind === 'windowed') expect(s.edits).toHaveLength(1)
      input.value = '!'
      input.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: '!' }))
      await s.flush()
      expect(s.current().doc.text).toBe('a你!b')
    },
  )

// Real WebKitGTK 2.52.6 / IBus trace: external preedit emits no DOM start/update;
// input(insertFromComposition, isComposing=true) precedes compositionend by 17ms.
for (const kind of ['ordinary', 'windowed'] as const)
  for (const mode of ['source', 'live'] as const)
    for (const outcome of ['commit', 'cancel'] as const)
      it(`${kind} ${mode} external preedit ${outcome} waits for the final event exactly once`, async () => {
        const original = '原😀文\r\nnext'
        const s = await setup(kind, mode, original, Selection.range(4, 0))
        const input = s.view.inputDOM
        input.focus()
        input.value = '中文'
        input.dispatchEvent(
          new InputEvent('input', {
            data: '中文',
            inputType: 'insertFromComposition',
            isComposing: true,
            bubbles: true,
          }),
        )
        await s.flush()
        expect(s.current().doc.text).toBe(original)
        expect(s.view.isComposing).toBe(true)
        input.dispatchEvent(
          new CompositionEvent('compositionend', {
            data: outcome === 'commit' ? '中文' : '',
            bubbles: true,
          }),
        )
        await s.flush()
        const first = outcome === 'commit' ? '中文\r\nnext' : original
        expect(s.current().doc.text).toBe(first)
        expect(s.current().undo().doc.text).toBe(original)
        if (kind === 'windowed') expect(s.edits).toHaveLength(outcome === 'commit' ? 1 : 0)
        expect(s.view.isComposing).toBe(false)
        expect(input.value).toBe('')
        // Equal consecutive commits are distinct input, never time/text deduped.
        input.value = '中文'
        input.dispatchEvent(
          new InputEvent('input', {
            data: '中文',
            inputType: 'insertFromComposition',
            isComposing: true,
            bubbles: true,
          }),
        )
        input.dispatchEvent(new CompositionEvent('compositionend', { data: '中文', bubbles: true }))
        await s.flush()
        const second = outcome === 'commit' ? '中文中文\r\nnext' : '中文\r\nnext'
        expect(s.current().doc.text).toBe(second)
        expect(s.current().undo().doc.text).toBe(first)
        expect(s.current().undo().redo().doc.text).toBe(second)
        // Ordinary non-composing input still commits immediately.
        input.value = '!'
        input.dispatchEvent(
          new InputEvent('input', { data: '!', inputType: 'insertText', bubbles: true }),
        )
        await s.flush()
        expect(s.current().doc.text).toBe(second.replace('\r\n', '!\r\n'))
      })

function beginPreedit(input: HTMLTextAreaElement, data = 'ni') {
  input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
  input.value = data
  input.dispatchEvent(new CompositionEvent('compositionupdate', { data, bubbles: true }))
}

function finishPreedit(input: HTMLTextAreaElement, data: string) {
  input.value = data
  input.dispatchEvent(new CompositionEvent('compositionend', { data, bubbles: true }))
}

for (const kind of ['ordinary', 'windowed'] as const) {
  for (const mode of ['source', 'live'] as const) {
    it(kind + ' ' + mode + ' anchors and commits at the original forward selection', async () => {
      const original = 'A原😀文B\r\nother'
      const s = await setup(kind, mode, original, Selection.range(1, 5))
      const { inputDOM: input, contentDOM, cursorLayerDOM } = s.view
      const cursor = () => cursorLayerDOM.querySelector<HTMLElement>('.milkup-cursor')!
      input.focus()
      const revision = s.view.selectionRevision
      const initialAnchor = input.style.left
      expect(cursor().dataset.position).toBe('5')
      beginPreedit(input)
      expect(cursor().dataset.position).toBe('1')
      expect(input.style.left).not.toBe(initialAnchor)
      const preedit = cursorLayerDOM.querySelector<HTMLElement>('.milkup-composition')!
      expect(preedit.style.left).toBe(cursor().style.left)
      const other = contentDOM.querySelector<HTMLElement>('.milkup-line[data-line="2"]')!
      const down = kind === 'ordinary' ? 'mousedown' : 'pointerdown'
      const press = new MouseEvent(down, { button: 0, bubbles: true, cancelable: true })
      other.dispatchEvent(press)
      expect(press.defaultPrevented).toBe(true)
      other.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      expect(s.view.selectionRevision).toBe(revision)
      expect(s.current().doc.text).toBe(original)
      finishPreedit(input, '')
      await s.flush()
      expect(cursor().dataset.position).toBe('5')
      expect(input.style.left).toBe(initialAnchor)
      expect(s.view.selectionRevision).toBe(revision)
      expect(s.current().history.canUndo).toBe(false)
      beginPreedit(input)
      finishPreedit(input, '你')
      await s.flush()
      expect(s.current().doc.text).toBe('A你B\r\nother')
      expect(s.current().selection.main.head).toBe(2)
      expect(s.current().undo().doc.text).toBe(original)
    })
  }

  it(kind + ' cannot acquire a read-only composition by unlocking later', async () => {
    const s = await setup(kind, 'source', 'ab', Selection.cursor(1))
    const input = s.view.inputDOM
    s.view.setEditable(false)
    beginPreedit(input)
    s.view.setEditable(true)
    finishPreedit(input, '旧')
    s.view.setEditable(false)
    beginPreedit(input)
    finishPreedit(input, '坏')
    s.view.setEditable(true)
    await s.flush()
    expect(s.current().doc.text).toBe('ab')
    expect(s.current().history.canUndo).toBe(false)
    expect(s.edits).toHaveLength(0)
    expect(input.value).toBe('')
  })

  it(kind + ' ignores a late end after recovering an abandoned start', async () => {
    const s = await setup(kind, 'source', 'ab', Selection.cursor(1))
    const input = s.view.inputDOM
    input.dispatchEvent(new CompositionEvent('compositionstart'))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    finishPreedit(input, '旧')
    await s.flush()
    expect(s.view.isComposing).toBe(false)
    expect(s.current().doc.text).toBe('a\nb')
    expect(s.current().undo().doc.text).toBe('ab')
  })

  it(kind + ' preserves IME keys even after an empty update', async () => {
    const s = await setup(kind, 'source', 'ab', Selection.cursor(1))
    const input = s.view.inputDOM
    input.focus()
    beginPreedit(input, '')
    for (const key of ['Enter', 'Delete', 'Process', 'Backspace']) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      input.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(false)
    }
    await s.flush()
    expect(s.current().doc.text).toBe('ab')
    expect(s.view.isComposing).toBe(true)
    finishPreedit(input, '你')
    await s.flush()
    expect(s.current().doc.text).toBe('a你b')
  })

  it(kind + ' leaves 229 with the IME during preedit and for external Process keys', async () => {
    const s = await setup(kind, 'live', 'ab', Selection.cursor(1))
    const input = s.view.inputDOM
    const legacy = (key: string) => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      Object.defineProperty(event, 'keyCode', { value: 229 })
      input.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(false)
    }
    legacy('Unidentified')
    legacy('Process')
    legacy('n')
    legacy('Enter')
    legacy('Delete')
    input.dispatchEvent(new CompositionEvent('compositionstart'))
    legacy('Enter')
    legacy('Delete')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
    await s.flush()
    expect(s.view.isComposing).toBe(true)
    expect(s.current().doc.text).toBe('ab')
    finishPreedit(input, '你')
    await s.flush()
    expect(s.current().doc.text).toBe('a你b')
  })
}

it('keeps a confirmed character through blur and a subsequent save lock', async () => {
  const s = await setup('windowed', 'live', 'A旧B', Selection.range(1, 2))
  const view = s.view as SourceDocumentView
  const other = document.createElement('button')
  document.body.append(other)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const barrier = view.runAfterPendingEdits(() => gate)
  view.inputDOM.focus()
  beginPreedit(view.inputDOM)
  other.focus()
  finishPreedit(view.inputDOM, '你')
  expect(view.isComposing).toBe(false)
  expect(view.hasPendingComposition).toBe(true)
  expect(() => view.setSelection(Selection.cursor(0))).toThrow(/composition/)
  view.setEditable(false)
  const flush = view.flushPendingEdits()
  release()
  await barrier
  await flush
  expect(view.hasPendingComposition).toBe(false)
  expect(s.current().doc.text).toBe('A你B')
  expect(s.edits).toHaveLength(1)
  expect(s.edits[0]).toMatchObject({ from: 1, to: 2, insert: '你', historyGroup: 'isolate' })
  expect(document.activeElement).toBe(other)
  view.setEditable(true)
  expect(s.current().undo().doc.text).toBe('A旧B')
})

it('flush drains equal confirmations received while the first write is in flight', async () => {
  let started!: () => void
  let release!: () => void
  const writing = new Promise<void>((resolve) => {
    started = resolve
  })
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const edits: SourceDocumentEdit[] = []
  let text = 'ab'
  const source = () =>
    new MemoryDocumentSource({ documentId: 'pending', text, version: edits.length })
  const view = new SourceDocumentView({
    parent: document.body,
    editable: true,
    source: source(),
    async onEdit(edit) {
      edits.push(edit)
      if (edits.length === 1) {
        started()
        await gate
      }
      text = text.slice(0, edit.from) + edit.insert + text.slice(edit.to)
      view.updateSource(source())
    },
  })
  views.push(view)
  await view.revealSelection(1, Selection.cursor(1))
  beginPreedit(view.inputDOM)
  finishPreedit(view.inputDOM, '你')
  const flushing = view.flushPendingEdits()
  await writing
  beginPreedit(view.inputDOM)
  finishPreedit(view.inputDOM, '你')
  release()
  await flushing
  expect(text).toBe('a你你b')
  expect(view.selection.main.head).toBe(3)
  expect(edits).toMatchObject([
    { from: 1, to: 1, insert: '你', historyGroup: 'isolate' },
    { from: 2, to: 2, insert: '你', historyGroup: 'isolate' },
  ])
})

it('retires an already rendered composition batch before a document round trip', async () => {
  const s = await setup('windowed', 'source', 'ab', Selection.cursor(1))
  const view = s.view as SourceDocumentView
  const old = view.source
  const next = new MemoryDocumentSource({ documentId: 'other', text: 'other' })
  let retired!: () => void
  const swapped = new Promise<void>((resolve) => {
    retired = resolve
  })
  view.dom.addEventListener('milkup-selection-change', function swap() {
    if (view.selection.main.head !== 2) return
    view.dom.removeEventListener('milkup-selection-change', swap)
    // The batch has been registered by the time this microtask runs, but its
    // native write timer has not fired yet.
    queueMicrotask(() => {
      view.updateSource(next)
      view.updateSource(old)
      retired()
    })
  })
  beginPreedit(view.inputDOM)
  finishPreedit(view.inputDOM, '你')
  await swapped
  await s.flush()
  expect(s.edits).toHaveLength(0)
  expect(s.current().doc.text).toBe('ab')
})
