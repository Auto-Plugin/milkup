import { ChangeSet, EditorState, MemoryTextDocument } from '@milkup/core'
import { describe, expect, it, vi } from 'vitest'
import { createMermaidFenceModes } from './mermaid-fence-modes'
import {
  createMermaidRenderSettings,
  mermaidRenderSettingsKey,
  renderMermaidRenderSettings,
} from './mermaid-render-settings'

describe('Mermaid plugin render settings', () => {
  it('defaults to mixed mode and ignores invalid legacy values', () => {
    expect(createMermaidRenderSettings().get()).toBe('live')
    expect(createMermaidRenderSettings({ getItem: () => 'invalid', setItem() {} }).get()).toBe(
      'live',
    )
  })
  it('keeps compatibility values local to each instance and preserves legacy storage', () => {
    const values = new Map([[mermaidRenderSettingsKey, 'preview']])
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value)
      },
    }
    const settings = createMermaidRenderSettings(storage)
    for (const mode of ['source', 'preview', 'live'] as const) {
      settings.set(mode)
      expect(settings.get()).toBe(mode)
      expect(createMermaidRenderSettings(storage).get()).toBe('live')
    }
    expect([...values]).toEqual([[mermaidRenderSettingsKey, 'preview']])
  })
  it('supports local mode changes when preference storage is unavailable', () => {
    const storage = {
      getItem: vi.fn(() => {
        throw new Error('denied')
      }),
      setItem: vi.fn(() => {
        throw new Error('full')
      }),
    }
    const settings = createMermaidRenderSettings(storage)
    expect(settings.get()).toBe('live')
    settings.set('source')
    expect(settings.get()).toBe('source')
    expect(storage.getItem).not.toHaveBeenCalled()
    expect(storage.setItem).not.toHaveBeenCalled()
  })
  it('rejects invalid runtime values', () => {
    const settings = createMermaidRenderSettings()
    expect(() => settings.set('invalid' as 'source')).toThrow()
    expect(settings.get()).toBe('live')
  })
  it.each(['source', 'preview', 'live'] as const)(
    'leaves the plugin details settings slot empty for legacy mode %s',
    (mode) => {
      expect(renderMermaidRenderSettings(mode)).toBe('')
    },
  )
  it('keeps the chosen mode on its own fence in the active document', () => {
    const modes = createMermaidFenceModes()
    const first = { documentId: 'doc', version: 1, from: 0, to: 20 }
    const second = { ...first, from: 30, to: 50 }
    modes.synchronize(first)
    expect(modes.set(first, 'source')).toBe(true)
    expect(modes.get(second)).toBeUndefined()
    expect(modes.set(second, 'preview')).toBe(true)
    expect(modes.get(first)).toBe('source')
    expect(modes.get(second)).toBe('preview')
    expect(modes.set(first, 'live')).toBe(true)
    expect(modes.get(first)).toBeUndefined()
    expect(modes.get(second)).toBe('preview')
  })
})

describe('Mermaid modes across memory document history', () => {
  const first = '```mermaid\r\nflowchart LR\r\nA-->B\r\n```'
  const second = first + '  \t'
  const text = ['# Title', first, second, 'Save sentinel'].join('\r\n\r\n')
  const a = text.indexOf(first)
  const b = text.indexOf(second)
  const rev = (version: number) => ({ documentId: 'memory', version })
  const left = (version: number, shift = 0) => ({
    ...rev(version),
    from: a + shift,
    to: a + first.length + shift,
  })
  const right = (version: number, shift = 0) => ({
    ...rev(version),
    from: b + shift,
    to: b + second.length + shift,
  })

  function fixture() {
    const modes = createMermaidFenceModes()
    modes.synchronize(rev(0))
    modes.set(left(0), 'source')
    modes.set(right(0), 'preview')
    let state = new EditorState({ doc: new MemoryTextDocument(text) })
    let version = 0
    return {
      modes,
      get state() {
        return state
      },
      edit(changes: ChangeSet, time = 0) {
        const before = state
        state = before.applyTransaction({ changes, time, origin: { type: 'input.type' } })
        modes.advance(rev(version), rev(version + 1), changes, { before, after: state })
        version++
      },
      move(direction: 'undo' | 'redo') {
        const before = state
        state = direction === 'undo' ? before.undo() : before.redo()
        modes.advanceHistory(rev(version), rev(version + 1), before, state, direction)
        version++
      },
    }
  }

  it('keeps independent modes on duplicate diagrams after a tail edit, undo and redo', () => {
    const f = fixture()
    f.edit(ChangeSet.insert(text.length, 'Z'))
    expect(f.modes.get(left(1))).toBe('source')
    expect(f.modes.get(right(1))).toBe('preview')
    f.move('undo')
    expect(f.state.doc.text).toBe(text)
    expect(f.modes.get(left(2))).toBe('source')
    expect(f.modes.get(right(2))).toBe('preview')
    f.move('redo')
    expect(f.state.doc.text).toBe(text + 'Z')
    expect(f.modes.get(left(3))).toBe('source')
    expect(f.modes.get(right(3))).toBe('preview')
  })

  it('reverses merged edits in order and preserves the latest view choice', () => {
    const f = fixture()
    f.edit(ChangeSet.insert(0, '😀'), 100)
    f.edit(ChangeSet.insert(2, '\r\n'), 110)
    expect(f.state.history.undoStack).toHaveLength(1)
    expect(f.modes.get(right(2, 4))).toBe('preview')
    f.modes.set(left(2, 4), 'live')
    f.move('undo')
    expect(f.modes.get(left(3))).toBeUndefined()
    expect(f.modes.get(right(3))).toBe('preview')
    f.move('redo')
    expect(f.modes.get(left(4, 4))).toBeUndefined()
    expect(f.modes.get(right(4, 4))).toBe('preview')
  })

  it('accounts for prior deltas when inverting edits before and inside fences', () => {
    const f = fixture()
    f.edit(
      ChangeSet.of([
        { from: 0, to: 1, insert: '###' },
        { from: a + 14, to: a + 14, insert: 'X' },
        { from: b - 2, to: b, insert: '' },
      ]),
    )
    const editedLeft = (version: number) => ({ ...left(version, 2), to: left(version, 3).to })
    expect(f.modes.get(editedLeft(1))).toBe('source')
    expect(f.modes.get(right(1, 1))).toBe('preview')
    f.move('undo')
    expect(f.modes.get(left(2))).toBe('source')
    expect(f.modes.get(right(2))).toBe('preview')
    f.move('redo')
    expect(f.modes.get(editedLeft(3))).toBe('source')
    expect(f.modes.get(right(3, 1))).toBe('preview')
  })

  it('never resurrects a destroyed boundary, even for identical replacement text', () => {
    const f = fixture()
    f.edit(ChangeSet.replace(a, a + first.length, first))
    expect(f.modes.get(left(1))).toBeUndefined()
    f.modes.set(left(1), 'preview')
    f.move('undo')
    expect(f.modes.get(left(2))).toBeUndefined()
    expect(f.modes.get(right(2))).toBe('preview')
    f.move('redo')
    expect(f.modes.get(left(3))).toBeUndefined()
    expect(f.modes.get(right(3))).toBe('preview')
  })

  it.each(['stale', 'gap', 'other doc', 'unrecorded', 'same text'])(
    'discards history without a proven revision and document pair (%s)',
    (reason) => {
      const f = fixture()
      f.edit(ChangeSet.insert(text.length, 'Z'))
      const before =
        reason === 'same text'
          ? new EditorState({
              doc: new MemoryTextDocument(f.state.doc.text),
              history: f.state.history,
            })
          : reason === 'unrecorded'
            ? f.state.applyTransaction({
                changes: ChangeSet.insert(text.length, '?'),
                historyGroup: 'isolate',
              })
            : f.state
      const previous = rev(reason === 'stale' ? 0 : 1)
      const next = {
        ...rev(reason === 'gap' ? 3 : 2),
        documentId: reason === 'other doc' ? 'new' : 'memory',
      }
      f.modes.advanceHistory(previous, next, before, before.undo(), 'undo')
      expect(f.modes.get({ ...left(2), ...next })).toBeUndefined()
      expect(f.modes.get({ ...right(2), ...next })).toBeUndefined()
    },
  )
})
