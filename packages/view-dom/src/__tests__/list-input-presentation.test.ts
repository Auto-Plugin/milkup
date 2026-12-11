import {
  ChangeSet,
  EditorState,
  MemoryDocumentSource,
  MemoryTextDocument,
  Selection,
} from '@milkup/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EditorView } from '../editor-view'
import { SourceDocumentView, type SourceDocumentEdit } from '../source-document-view'
import {
  domRectForLineSourcePosition,
  sourcePositionToVisualOffsetInLine,
} from '../source-position-mapping'

const views: Array<EditorView | SourceDocumentView> = []
afterEach(() => {
  views.splice(0).forEach((view) => view.destroy())
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

async function setup(
  kind: 'ordinary' | 'windowed',
  text = '',
  mode: 'source' | 'live' = 'live',
  selection = Selection.cursor(text.length),
  editable = true,
) {
  let state = new EditorState({ doc: new MemoryTextDocument(text), selection })
  let version = 0
  const edits: SourceDocumentEdit[] = []
  const source = () =>
    new MemoryDocumentSource({ documentId: 'list-input', document: state.doc, version })
  const view =
    kind === 'ordinary'
      ? new EditorView({ parent: document.body, state, mode, editable })
      : new SourceDocumentView({
          parent: document.body,
          source: source(),
          mode,
          editable,
          backgroundMarkdownWarmup: false,
          virtualViewport: { enabled: true, viewportHeight: 120, overscanLines: 6 },
          onEdit(edit) {
            edits.push(edit)
            state = state.applyTransaction({
              changes: ChangeSet.replace(edit.from, edit.to, edit.insert),
              ...(edit.selectionAfter ? { selection: edit.selectionAfter } : {}),
              ...(edit.historyGroup ? { historyGroup: edit.historyGroup } : {}),
            })
            version++
            ;(view as SourceDocumentView).updateSource(source())
          },
        })
  views.push(view)
  const current = () => (view instanceof EditorView ? view.state : state)
  const flush = async () => {
    if (view instanceof SourceDocumentView) {
      await view.flushPendingEdits()
      await view.renderVisibleWindow()
    }
  }
  const replaceState = async (next: EditorState) => {
    if (view instanceof EditorView) view.updateState(next)
    else {
      state = next
      version++
      view.updateSource(source())
      await view.revealSelection(
        state.doc.lineAt(state.selection.main.head).number,
        state.selection,
      )
    }
  }
  const select = async (next: Selection) => {
    await replaceState(current().applyTransaction({ selection: next }))
  }
  const key = async (key: string, shiftKey = false) => {
    view.inputDOM.dispatchEvent(
      new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }),
    )
    await flush()
  }
  const type = async (text: string) => {
    for (const character of text) await key(character)
  }
  if (view instanceof SourceDocumentView)
    await view.revealSelection(state.doc.lineAt(selection.main.head).number, selection)
  return { view, current, flush, select, key, type, replaceState, edits }
}

describe('ordinary empty-task projection fallback', () => {
  it.each([' ', 'x', 'X'])(
    'matches read-only checkbox presentation for [%s] when DOM geometry is unavailable',
    async (check) => {
      // Force overlay placement through its projection fallback, even if the
      // test DOM gains layout support. The public coordinate helpers use the
      // same projection independently of the rendered DOM.
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect())
      const text = `- [${check}]`
      const s = await setup('ordinary', text, 'live', Selection.cursor(text.length), false)
      const view = s.view as EditorView
      const state = view.state
      const cursor = () => view.cursorLayerDOM.querySelector<HTMLElement>('.milkup-cursor')!
      const task = () => view.contentDOM.querySelector<HTMLButtonElement>('[role="checkbox"]')
      const expectProjection = (disabled: boolean) => {
        expect(task()?.disabled).toBe(disabled)
        expect(task()?.getAttribute('aria-checked')).toBe(String(check !== ' '))
        expect(cursor().dataset.offset).toBe('0')
        expect(cursor().style.left).toBe('0px')
        expect(view.positionToRect(text.length, { charWidth: 8 }).left).toBe(0)
        expect(view.coordinateToPosition({ x: 0, y: 0 }, { charWidth: 8 })).toBe(text.length)
        expect(view.coordinateToPosition({ x: 8, y: 0 }, { charWidth: 8 })).toBe(text.length)
      }

      expectProjection(true)
      view.setEditable(true)
      expectProjection(false)
      view.setEditable(false)
      expectProjection(true)
      expect(view.state).toBe(state)
    },
  )
})

// Exercise the actual rendered nodes. Model the native observation: the gap
// before the checkbox ends at x=29, the checkbox spans 30..44, and its following
// text starts at 49 after the existing CSS margin/gap. No source text is faked.
function mockEmptyTaskGeometry(textRanges: boolean) {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.classList.contains('milkup-marker-hidden')) return new DOMRect()
    if (this.classList.contains('milkup-task-marker')) return new DOMRect(30, 12, 14, 14)
    if (this.classList.contains('milkup-line')) return new DOMRect(26, 10, 200, 21)
    if (this.classList.contains('milkup-list-content'))
      return new DOMRect(49, 10, (Number(this.dataset.to) - Number(this.dataset.from)) * 8, 16)
    if (this.dataset.from === '1' && this.dataset.to === '2') return new DOMRect(26, 10, 3, 16)
    return new DOMRect()
  })
  const createRange = document.createRange.bind(document)
  vi.spyOn(document, 'createRange').mockImplementation(() => {
    const range = createRange()
    range.getBoundingClientRect = () => {
      if (!textRanges) return new DOMRect()
      const parent = range.startContainer.parentElement!
      const element = parent.closest<HTMLElement>('.milkup-list-content') ?? parent
      const rect = element.getBoundingClientRect()
      const width = element.classList.contains('milkup-list-content') ? 8 : 3
      return new DOMRect(rect.left + range.startOffset * width, 10, 0, 16)
    }
    range.getClientRects = () => [range.getBoundingClientRect()] as unknown as DOMRectList
    return range
  })
}

for (const kind of ['ordinary', 'windowed'] as const)
  for (const textRanges of [true, false])
    it.each([' ', 'x', 'X'])(
      `${kind} empty [%s] caret follows the checkbox with ${textRanges ? 'native text ranges' : 'element geometry fallback'}`,
      async (check) => {
        mockEmptyTaskGeometry(textRanges)
        const s = await setup(kind)
        await s.type(`- [${check}] `)
        const line = () => s.view.contentDOM.querySelector<HTMLElement>('[data-line="1"]')!
        const cursor = () => s.view.cursorLayerDOM.querySelector<HTMLElement>('.milkup-cursor')!
        const assertEmptyCaret = () => {
          const task = line().querySelector<HTMLElement>('[role="checkbox"]')!
          expect(s.current().selection.main.head).toBe(6)
          expect(Number(cursor().dataset.position)).toBe(6)
          expect(Number.parseFloat(cursor().style.left)).toBe(49)
          expect(Number.parseFloat(cursor().style.left)).toBeGreaterThan(
            task.getBoundingClientRect().right,
          )
          const anchor = line().querySelector<HTMLElement>('.milkup-list-content')!
          expect([anchor.dataset.from, anchor.dataset.to]).toEqual(['6', '6'])
          expect(
            domRectForLineSourcePosition(document, line(), s.view.cursorLayerDOM, 6, {
              allowGeometryFallback: true,
            })?.left,
          ).toBe(49)
        }
        assertEmptyCaret()

        // Pointer mapping through that empty DOM anchor must stay at source EOL.
        line()
          .querySelector<HTMLElement>('.milkup-list-content')!
          .dispatchEvent(
            new MouseEvent(kind === 'ordinary' ? 'mousedown' : 'pointerdown', {
              bubbles: true,
              button: 0,
              clientX: 49,
              clientY: 18,
            }),
          )
        await s.flush()
        assertEmptyCaret()
        expect(s.current().doc.text).toBe(`- [${check}] `)
        expect(s.current().doc.text).not.toContain('\u200b')

        if (textRanges) {
          await s.key('a')
          expect(s.current().doc.text).toBe(`- [${check}] a`)
          expect(Number.parseFloat(cursor().style.left)).toBe(57)
          await s.key('Backspace')
          assertEmptyCaret()
          await s.replaceState(s.current().undo())
          expect(s.current().doc.text).toBe(`- [${check}] a`)
          expect(Number.parseFloat(cursor().style.left)).toBe(57)
          await s.replaceState(s.current().redo())
          assertEmptyCaret()
        }
      },
    )

for (const kind of ['ordinary', 'windowed'] as const) {
  describe(`${kind} list input presentation`, () => {
    it('distinguishes a stored Setext underline from identical live list input', async () => {
      const title = 'title\n'
      const stored = await setup(kind, title + '- ')
      const row = (view: EditorView | SourceDocumentView) =>
        view.contentDOM.querySelector<HTMLElement>('[data-line="2"]')!
      expect(row(stored.view).classList.contains('milkup-block-heading')).toBe(true)
      expect(row(stored.view).querySelector('.milkup-list-marker')).toBeNull()

      const live = await setup(kind, title)
      await live.type('- ')
      expect(live.current().doc.text).toBe(stored.current().doc.text)
      expect(row(live.view).querySelector('.milkup-list-marker')).not.toBeNull()
      expect(row(live.view).classList.contains('milkup-block-heading')).toBe(false)

      live.view.setMode('preview')
      await live.flush()
      expect(row(live.view).classList.contains('milkup-block-heading')).toBe(true)
    })

    for (const bullet of ['-', '*', '+'])
      for (const check of [' ', 'x', 'X'])
        it(`renders only hyphen-space lists while typing ${bullet} [${check}] one key at a time`, async () => {
          const s = await setup(kind)
          let expected = ''
          for (const character of `${bullet} [${check}] `) {
            expected += character
            await s.key(character)
            expect(s.current().doc.text).toBe(expected)
            expect(s.current().selection.main.head).toBe(expected.length)
            const line = s.view.contentDOM.querySelector<HTMLElement>('[data-line="1"]')!
            const marker = line.querySelector('.milkup-list-marker')
            const task = line.querySelector<HTMLElement>('[role="checkbox"]')
            if (bullet !== '-' || expected.length === 1) {
              expect(line.textContent).toBe(expected)
              expect(line.classList.contains('milkup-block-list')).toBe(false)
              expect(marker).toBeNull()
              expect(task).toBeNull()
            } else if (expected.length < 5) {
              expect(marker?.textContent).toBe('•')
              expect(task).toBeNull()
              expect(line.textContent).toContain(expected.slice(2))
            } else {
              expect(marker).toBeNull()
              expect(task?.getAttribute('aria-checked')).toBe(String(check !== ' '))
              expect([task?.dataset.from, task?.dataset.to]).toEqual(['2', String(expected.length)])
            }
          }
        })

    it('keeps the bare bullet addressable before and after its source character', async () => {
      const s = await setup(kind)
      await s.key('-')
      const line = s.view.contentDOM.querySelector<HTMLElement>('[data-line="1"]')!
      expect(sourcePositionToVisualOffsetInLine(line, 0)).toBe(0)
      expect(sourcePositionToVisualOffsetInLine(line, 1)).toBe(1)
      if (s.view instanceof EditorView) {
        expect(s.view.coordinateToPosition({ x: 0, y: 0 })).toBe(0)
        expect(s.view.coordinateToPosition({ x: 8, y: 0 })).toBe(1)
      }
      line.getBoundingClientRect = () => new DOMRect(0, 0, 100, 20)
      line.dispatchEvent(
        new MouseEvent(kind === 'ordinary' ? 'mousedown' : 'pointerdown', {
          bubbles: true,
          button: 0,
          clientX: 0,
          clientY: 10,
        }),
      )
      await s.flush()
      expect(
        (s.view instanceof EditorView ? s.view.state.selection : s.view.selection).main.head,
      ).toBe(0)
      expect(s.current().doc.text).toBe('-')
    })

    it('reverses incomplete prefixes by Backspace and reprojects undo/redo without rewriting text', async () => {
      const s = await setup(kind)
      await s.type('- [ ]')
      for (const expected of ['- [ ', '- [', '- ']) {
        await s.key('Backspace')
        expect(s.current().doc.text).toBe(expected)
        expect(s.view.contentDOM.querySelector('[role="checkbox"]')).toBeNull()
      }
      // Keep the established empty-list Backspace action: exit the whole prefix.
      await s.key('Backspace')
      expect(s.current().doc.text).toBe('')
      await s.replaceState(s.current().undo())
      expect(s.current().doc.text).toBe('- ')
      expect(s.view.contentDOM.querySelector('.milkup-list-marker')?.textContent).toBe('•')
      await s.replaceState(s.current().redo())
      expect(s.current().doc.text).toBe('')
    })

    it('removes and restores the task separator with exact selection and isolated toggle history', async () => {
      const s = await setup(kind)
      await s.type('- [ ] ')
      await s.select(Selection.range(6, 5))
      await s.key('Backspace')
      expect(s.current().doc.text).toBe('- [ ]')
      expect(s.current().selection.main.head).toBe(5)
      expect(s.view.contentDOM.querySelector('[role="checkbox"]')?.getAttribute('data-to')).toBe(
        '5',
      )
      await s.replaceState(s.current().undo())
      expect(s.current().doc.text).toBe('- [ ] ')
      expect(s.current().selection).toEqual(Selection.range(6, 5))
      expect(s.view.contentDOM.querySelector('[role="checkbox"]')).not.toBeNull()
      await s.replaceState(s.current().redo())
      expect(s.view.contentDOM.querySelector('[role="checkbox"]')?.getAttribute('data-to')).toBe(
        '5',
      )
      await s.key(' ')
      const selection = s.current().selection
      s.view.contentDOM.querySelector<HTMLElement>('[role="checkbox"]')!.click()
      await s.flush()
      expect(s.current().doc.text).toBe('- [x] ')
      expect(s.current().selection).toEqual(selection)
      await s.replaceState(s.current().undo())
      expect(s.current().doc.text).toBe('- [ ] ')
      expect(
        s.view.contentDOM.querySelector('[role="checkbox"]')?.getAttribute('aria-checked'),
      ).toBe('false')
      await s.replaceState(s.current().redo())
      expect(s.current().doc.text).toBe('- [x] ')
    })

    it('preserves indented task offsets and ordinary indent/outdent history', async () => {
      const s = await setup(kind, '- parent\n  ')
      await s.key('-')
      let line = s.view.contentDOM.querySelector<HTMLElement>('[data-line="2"]')!
      expect(line.querySelector('.milkup-list-marker')).toBeNull()
      await s.type(' [x] child')
      line = s.view.contentDOM.querySelector<HTMLElement>('[data-line="2"]')!
      expect(line.querySelector<HTMLElement>('[role="checkbox"]')?.dataset.from).toBe('13')
      const nested = s.current().doc.text
      await s.key('Tab', true)
      expect(s.current().doc.text).toBe('- parent\n- [x] child')
      await s.replaceState(s.current().undo())
      expect(s.current().doc.text).toBe(nested)
      expect(s.current().selection.main.head).toBe(nested.length)
      await s.key('Tab', true)
      await s.key('Tab')
      expect(s.current().doc.text).toBe(nested)
    })

    it('does not interpret an uncommitted composition as a bullet or task separator', async () => {
      const s = await setup(kind)
      await s.key('-')
      s.view.inputDOM.dispatchEvent(new CompositionEvent('compositionstart'))
      s.view.inputDOM.value = ' '
      s.view.inputDOM.dispatchEvent(new CompositionEvent('compositionupdate', { data: ' ' }))
      expect(s.current().doc.text).toBe('-')
      expect(s.view.contentDOM.querySelector('.milkup-list-marker')).toBeNull()
      s.view.inputDOM.dispatchEvent(new CompositionEvent('compositionend', { data: ' ' }))
      await s.flush()
      expect(s.current().doc.text).toBe('- ')
      await s.type('[ ')
      s.view.inputDOM.dispatchEvent(new CompositionEvent('compositionstart'))
      s.view.inputDOM.value = ']'
      s.view.inputDOM.dispatchEvent(new CompositionEvent('compositionupdate', { data: ']' }))
      expect(s.current().doc.text).toBe('- [ ')
      expect(s.view.contentDOM.querySelector('[role="checkbox"]')).toBeNull()
      s.view.inputDOM.dispatchEvent(new CompositionEvent('compositionend', { data: ']' }))
      await s.flush()
      expect(s.current().doc.text).toBe('- [ ]')
      expect(
        s.view.contentDOM.querySelector('[role="checkbox"]')?.getAttribute('aria-checked'),
      ).toBe('false')
    })

    it.each(['source', 'code'] as const)(
      'keeps every typed prefix literal in %s',
      async (context) => {
        const prefix = context === 'code' ? '```\n' : ''
        const suffix = context === 'code' ? '\n```' : ''
        const s = await setup(
          kind,
          prefix + suffix,
          context === 'source' ? 'source' : 'live',
          Selection.cursor(prefix.length),
        )
        let inserted = ''
        for (const character of '- [ ] ') {
          inserted += character
          await s.key(character)
          expect(s.current().doc.text).toBe(prefix + inserted + suffix)
          expect(
            s.view.contentDOM.querySelector('.milkup-list-marker, [role="checkbox"]'),
          ).toBeNull()
        }
      },
    )

    it('keeps a bracket followed directly by a word literal', async () => {
      const s = await setup(kind)
      await s.type('- [x]word ')
      expect(s.view.contentDOM.querySelector('[role="checkbox"]')).toBeNull()
      expect(s.current().doc.text).toBe('- [x]word ')
    })

    it('keeps loaded empty tasks and refreshes Home/End/arrow presentation without a document revision', async () => {
      const text = '- [ ]\nnext'
      const s = await setup(kind, text, 'live', Selection.cursor(0))
      const doc = s.current().doc
      expect(s.view.contentDOM.querySelector('[role="checkbox"]')).not.toBeNull()
      const keyWithoutWindowRefresh = async (key: string) => {
        s.view.inputDOM.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
        )
        if (s.view instanceof SourceDocumentView) await s.view.flushPendingEdits()
      }
      await keyWithoutWindowRefresh('End')
      expect(
        s.view.contentDOM.querySelector('[role="checkbox"]')?.getAttribute('aria-checked'),
      ).toBe('false')
      expect(s.view.contentDOM.querySelector('[data-line="1"]')?.textContent).not.toContain('[ ]')
      await keyWithoutWindowRefresh('Home')
      expect(s.view.contentDOM.querySelector('[role="checkbox"]')).not.toBeNull()
      await keyWithoutWindowRefresh('End')
      expect(
        s.view.contentDOM.querySelector('[role="checkbox"]')?.getAttribute('aria-checked'),
      ).toBe('false')
      await keyWithoutWindowRefresh('ArrowDown')
      expect(s.view.contentDOM.querySelector('[role="checkbox"]')).not.toBeNull()
      expect(s.current().doc).toBe(doc)
      expect(s.current().doc.text).toBe(text)
      expect(s.current().history.canUndo).toBe(false)
      expect(s.edits).toHaveLength(0)
    })

    it('updates collapsed and reversed host selections without changing the source version', async () => {
      const s = await setup(kind, '- [x]', 'live', Selection.cursor(0))
      const doc = s.current().doc
      const selectWithoutSourceUpdate = (selection: Selection) => {
        if (s.view instanceof EditorView)
          s.view.updateState(s.view.state.applyTransaction({ selection }))
        else s.view.setSelection(selection)
      }
      for (const selection of [
        Selection.cursor(5),
        Selection.range(5, 2),
        Selection.cursor(5),
        Selection.cursor(0),
      ]) {
        selectWithoutSourceUpdate(selection)
        const actual = s.view instanceof EditorView ? s.view.state.selection : s.view.selection
        expect(actual).toEqual(selection)
        expect(
          s.view.contentDOM.querySelector('[role="checkbox"]')?.getAttribute('aria-checked'),
        ).toBe('true')
        expect(s.view.contentDOM.querySelector('.milkup-list-marker')).toBeNull()
      }
      expect(s.current().doc).toBe(doc)
      expect(s.edits).toHaveLength(0)
    })

    it('preserves empty-task read-only presentation and updates editability without altering text', async () => {
      const s = await setup(kind, '- [X]', 'live', Selection.cursor(5), false)
      const doc = s.current().doc
      const task = () => s.view.contentDOM.querySelector<HTMLButtonElement>('[role="checkbox"]')
      expect(task()?.getAttribute('aria-checked')).toBe('true')
      expect(task()?.disabled).toBe(true)
      s.view.setEditable(true)
      await vi.waitFor(() => expect(task()?.disabled).toBe(false))
      s.view.setEditable(false)
      await vi.waitFor(() => expect(task()?.disabled).toBe(true))
      expect(task()?.getAttribute('aria-checked')).toBe('true')
      expect(s.current().doc).toBe(doc)
      expect(s.edits).toHaveLength(0)
    })

    it('loads alternate bullets and toggles a task without changing its delimiter or line endings', async () => {
      const original = '* plain\r\n+ [ ] 中文\r\n-\t[X]\ttab'
      const s = await setup(kind, original, 'live', Selection.cursor(0))
      const line = (number: number) =>
        s.view.contentDOM.querySelector<HTMLElement>(`[data-line="${number}"]`)!
      expect(line(1).querySelector('.milkup-list-marker')?.textContent).toBe('•')
      const box = () => line(2).querySelector<HTMLButtonElement>('[role="checkbox"]')!
      expect(box().getAttribute('aria-checked')).toBe('false')
      expect(line(2).querySelector('.milkup-list-marker')).toBeNull()
      expect(line(3).querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('true')
      box().click()
      await s.flush()
      expect(s.current().doc.text).toBe(original.replace('+ [ ]', '+ [x]'))
      expect(box().getAttribute('aria-checked')).toBe('true')
      box().dispatchEvent(
        new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }),
      )
      await s.flush()
      expect(s.current().doc.text).toBe(original)
      await s.select(Selection.cursor('* plain'.length))
      await s.key('Enter')
      expect(s.current().doc.text).toMatch(/^\* plain\r?\n\* \r\n/u)
      expect(line(2).querySelector('.milkup-list-marker')?.textContent).toBe('•')
    })

    it('keeps identical typed and loaded markers independent across a preceding edit', async () => {
      const s = await setup(kind, '* item\n', 'live', Selection.cursor(7))
      await s.type('* item')
      const markers = () =>
        Array.from(s.view.contentDOM.querySelectorAll('.milkup-list-marker')).map(
          (el) => el.closest<HTMLElement>('[data-line]')!.dataset.line,
        )
      expect(markers()).toEqual(['1'])
      // Use navigation keys so the host does not replace the bound source.
      await s.key('ArrowUp')
      await s.key('End')
      await s.key('!')
      expect(s.current().doc.text).toBe('* item!\n* item')
      expect(markers()).toEqual(['1'])
      expect(s.view.contentDOM.querySelector('[data-line="2"]')?.textContent).toBe('* item')
    })

    it('keeps an inserted tab after a fresh hyphen literal and opens the same bytes as Markdown', async () => {
      const s = await setup(kind, '-', 'live', Selection.cursor(1))
      s.view.inputDOM.value = '\t'
      s.view.inputDOM.dispatchEvent(
        new InputEvent('input', { inputType: 'insertText', data: '\t' }),
      )
      await s.flush()
      await s.type('[x] tab')
      expect(s.current().doc.text).toBe('-\t[x] tab')
      expect(s.view.contentDOM.querySelector('.milkup-list-marker, [role="checkbox"]')).toBeNull()
      const opened = await setup(kind, s.current().doc.text)
      expect(
        opened.view.contentDOM.querySelector('[role="checkbox"]')?.getAttribute('aria-checked'),
      ).toBe('true')
    })

    it.each([
      ['Tab', '\t', false],
      ['ASCII space', ' ', true],
    ] as const)(
      'types a hyphen before an existing %s separator',
      async (_name, separator, formats) => {
        const s = await setup(kind)
        s.view.inputDOM.value = separator
        s.view.inputDOM.dispatchEvent(
          new InputEvent('input', { inputType: 'insertText', data: separator }),
        )
        await s.flush()
        await s.type('[x] task')
        await s.key('Home')
        await s.key('-')

        const text = `-${separator}[x] task`
        expect(s.current().doc.text).toBe(text)
        const line = s.view.contentDOM.querySelector<HTMLElement>('[data-line="1"]')!
        expect(line.querySelector('.milkup-list-marker')).toBeNull()
        expect(line.classList.contains('milkup-block-list')).toBe(formats)
        if (formats) {
          expect(line.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('true')
        } else {
          expect(line.querySelector('[role="checkbox"]')).toBeNull()
          expect(line.textContent).toBe(text)
        }
        const opened = await setup(kind, text)
        expect(
          opened.view.contentDOM.querySelector('[role="checkbox"]')?.getAttribute('aria-checked'),
        ).toBe('true')
      },
    )

    it('retains ordered-marker compatibility and loaded tab-delimited tasks', async () => {
      const s = await setup(kind, '1.\n-\t[x]\t', 'live', Selection.cursor(0))
      expect(
        s.view.contentDOM.querySelector('[data-line="1"] .milkup-list-marker')?.textContent,
      ).toBe('1.')
      expect(
        s.view.contentDOM
          .querySelector('[data-line="2"] [role="checkbox"]')
          ?.getAttribute('aria-checked'),
      ).toBe('true')
    })
  })
}

it('invalidates table and clipboard context and clamps both endpoints on source replacement', async () => {
  const text = '| Name | Value |\n| --- | --- |\n| one | two |'
  const at = text.indexOf('two')
  const s = await setup('windowed', text, 'live', Selection.cursor(at))
  const view = s.view as SourceDocumentView
  await view.renderVisibleWindow()
  expect(view.activeTable).toBeDefined()
  expect(view.clipboardSource?.blocks.some((block) => block.type === 'table')).toBe(true)
  let tableDuringCommit: unknown = true
  let clipboardDuringCommit: unknown = true
  const update = view.updateSource.bind(view)
  vi.spyOn(view, 'updateSource').mockImplementationOnce((next) => {
    update(next)
    tableDuringCommit = view.activeTable
    clipboardDuringCommit = view.clipboardSource
  })
  await s.key('a')
  expect(tableDuringCommit).toBeUndefined()
  expect(clipboardDuringCommit).toBeUndefined()
  expect(view.activeTable).toBeDefined()
  view.setSelection(Selection.range(at + 1, at))
  view.updateSource(
    new MemoryDocumentSource({
      documentId: view.source.documentId,
      document: new MemoryTextDocument('x'),
      version: view.source.version + 1,
    }),
  )
  expect(view.activeTable).toBeUndefined()
  expect(view.clipboardSource).toBeUndefined()
  expect(view.selection).toEqual(Selection.cursor(1))
  await view.renderVisibleWindow()
  expect(view.clipboardSource?.text).toBe('x')
  expect(view.clipboardSource?.blocks.some((block) => block.type === 'table')).toBe(false)
})

it('clamps an unrelated shorter source arriving during a local edit', async () => {
  const source = (text: string, version: number) =>
    new MemoryDocumentSource({
      documentId: 'external-reload',
      document: new MemoryTextDocument(text),
      version,
    })
  const view = new SourceDocumentView({
    parent: document.body,
    source: source('original', 0),
    mode: 'live',
    editable: true,
    backgroundMarkdownWarmup: false,
    onEdit() {
      view.updateSource(source('x', 1))
    },
  })
  views.push(view)
  await view.revealSelection(1, Selection.cursor(8))
  view.inputDOM.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'A', bubbles: true, cancelable: true }),
  )
  await view.flushPendingEdits()
  expect(view.source.length).toBe(1)
  expect(view.selection).toEqual(Selection.cursor(1))
})

it('keeps optimistic typing in order when an earlier memory-source commit returns', async () => {
  let state = new EditorState({ doc: new MemoryTextDocument('') })
  let version = 0
  const source = () =>
    new MemoryDocumentSource({ documentId: 'input-commit', document: state.doc, version })
  let entered!: () => void
  let release!: () => void
  const firstCommit = new Promise<void>((resolve) => {
    entered = resolve
  })
  const resume = new Promise<void>((resolve) => {
    release = resolve
  })
  const view = new SourceDocumentView({
    parent: document.body,
    source: source(),
    mode: 'live',
    editable: true,
    backgroundMarkdownWarmup: false,
    async onEdit(edit) {
      if (version === 0) {
        entered()
        await resume
      }
      state = state.applyTransaction({
        changes: ChangeSet.replace(edit.from, edit.to, edit.insert),
      })
      version++
      view.updateSource(source())
    },
  })
  views.push(view)
  const type = (key: string) =>
    view.inputDOM.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
    )
  await view.renderVisibleWindow()
  try {
    type('A')
    await firstCommit
    type('B')
    await vi.waitFor(() => expect(view.selection.main.head).toBe(2))
  } finally {
    release()
  }
  await view.flushPendingEdits()
  expect(view.selection.main.head).toBe(2)
  type('C')
  await view.flushPendingEdits()
  expect(state.doc.text).toBe('ABC')
})
