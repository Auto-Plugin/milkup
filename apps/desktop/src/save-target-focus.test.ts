// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSaveTargetChooser } from './save-target-focus'

afterEach(() => {
  vi.runOnlyPendingTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

function setup(allowLateWindowFocus = true) {
  vi.useFakeTimers()
  const editor = document.createElement('textarea')
  const search = document.createElement('input')
  document.body.append(editor, search)
  editor.value = '中文 abc'
  editor.setSelectionRange(1, 4)
  editor.readOnly = true
  editor.focus()
  const focus = vi.spyOn(editor, 'focus')
  const state = { active: true, id: 'A', editor, blocked: false }
  vi.spyOn(document, 'hasFocus').mockImplementation(() => state.active)
  const select = vi.fn(async (path: string): Promise<string | undefined> => path)
  const choose = createSaveTargetChooser({
    select,
    documentId: () => state.id,
    currentEditorInput: () => state.editor,
    blocked: () => state.blocked,
    allowLateWindowFocus,
  })
  const leave = () => {
    state.active = false
    window.dispatchEvent(new Event('blur'))
    editor.blur()
  }
  const activate = () => {
    state.active = true
    window.dispatchEvent(new Event('focus'))
  }
  const finishInBackground = async () => {
    const result = choose('a.md')
    leave()
    await expect(result).resolves.toBe('a.md')
    expect(focus).not.toHaveBeenCalled()
  }
  return { editor, search, state, select, choose, focus, leave, activate, finishInBackground }
}

describe('native Save As focus ownership', () => {
  it('finishes the save before Linux activation, then restores once without scrolling', async () => {
    const { finishInBackground, activate, focus, editor } = setup()
    await finishInBackground()
    activate()
    expect(focus).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(document.activeElement).toBe(editor)
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([1, 4])
    editor.blur()
    activate()
    vi.runAllTimers()
    expect(focus).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('preserves the immediate return on cancel (late=%s)', async (late) => {
    const { select, choose, leave, activate, editor } = setup(late)
    select.mockResolvedValueOnce(undefined)
    const result = choose('a.md')
    leave()
    activate()
    await expect(result).resolves.toBeUndefined()
    expect(document.activeElement).toBe(editor)
  })

  it('leaves cancellation unchanged when the window returns later', async () => {
    const { select, choose, leave, activate, editor } = setup()
    select.mockResolvedValueOnce(undefined)
    const result = choose('a.md')
    leave()
    await expect(result).resolves.toBeUndefined()
    activate()
    vi.advanceTimersByTime(1)
    expect(document.activeElement).toBe(editor)
  })

  it('does not schedule a later repair on other platforms', async () => {
    const { finishInBackground, activate, focus } = setup(false)
    await finishInBackground()
    activate()
    vi.runAllTimers()
    expect(focus).not.toHaveBeenCalled()
  })

  it('requires an editor owner and actual window blur', async () => {
    const { choose, search, focus, editor, activate } = setup()
    const pending = choose('a.md')
    editor.blur()
    await pending
    search.focus()
    const other = choose('b.md')
    search.blur()
    window.dispatchEvent(new Event('blur'))
    await other
    activate()
    vi.runAllTimers()
    expect(focus).not.toHaveBeenCalled()
  })

  it('does not take back focus after another control gains and loses it', async () => {
    const { choose, leave, activate, search, focus } = setup()
    const result = choose('a.md')
    leave()
    search.focus()
    search.blur()
    await result
    activate()
    vi.runAllTimers()
    expect(focus).not.toHaveBeenCalled()
  })

  it('lets a directed focus in the returning window win', async () => {
    const { finishInBackground, activate, search, focus } = setup()
    await finishInBackground()
    activate()
    search.focus()
    vi.runAllTimers()
    expect(document.activeElement).toBe(search)
    expect(focus).not.toHaveBeenCalled()
  })

  it.each(['pointerdown', 'keydown', 'compositionstart', 'visibilitychange'])(
    'cancels on %s even without an active control',
    async (type) => {
      const { finishInBackground, activate, focus } = setup()
      await finishInBackground()
      activate()
      document.body.dispatchEvent(new Event(type))
      vi.runAllTimers()
      expect(focus).not.toHaveBeenCalled()
    },
  )

  it.each(['document', 'input', 'blocked', 'blur', 'expired', 'new chooser'])(
    'rejects a stale return after %s',
    async (cause) => {
      const { finishInBackground, state, activate, leave, choose, focus } = setup()
      await finishInBackground()
      if (cause === 'expired') vi.advanceTimersByTime(301)
      if (cause === 'new chooser') await choose('b.md')
      activate()
      if (cause === 'document') state.id = 'B'
      if (cause === 'input') state.editor = document.createElement('textarea')
      if (cause === 'blocked') state.blocked = true
      if (cause === 'blur') {
        leave()
        activate()
      }
      vi.runAllTimers()
      expect(focus).not.toHaveBeenCalled()
    },
  )
})
