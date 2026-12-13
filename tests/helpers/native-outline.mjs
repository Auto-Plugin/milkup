import assert from 'node:assert/strict'

export function outlineArchiveStaged(entry, archivePath) {
  if (!entry || entry.tombstone) return false
  return (entry.pending?.generation ?? entry.active)?.sourcePath === archivePath
}

// The input proxy ignores pointer events. A click at its caret coordinates can
// move the cursor or hit a control underneath. Traverse the five workspace
// regions with the real shortcut instead, before arming any latency measurement.
export async function focusOutlineEditor(app) {
  for (let steps = 0; steps <= 5; steps++) {
    if (
      await app.execute(
        'return document.activeElement?.matches("[data-editor-host] .milkup-input-proxy") === true',
      )
    )
      return
    if (steps < 5) await app.key('F6')
  }
  throw Error('Editor input did not receive focus after a full F6 cycle')
}

export async function undoAndSaveOutline(app, sourcePath, hasOriginalBytes) {
  const edited = await app.probe()
  assert.equal(edited.path, sourcePath)
  assert.equal(edited.dirty, true, 'A pending edit is required before undo')
  assert(Number.isSafeInteger(edited.version) && edited.version > edited.savedVersion)
  await app.key('ctrl+z')
  await app.key('ctrl+s')
  // The dirty dot is hidden during a save and the original bytes are already
  // on disk. Require the host to acknowledge the newer undo revision as saved.
  return app.until(
    async () => {
      const state = await app.probe()
      if (
        state.path !== sourcePath ||
        state.saving !== false ||
        state.dirty !== false ||
        !Number.isSafeInteger(state.version) ||
        state.version <= edited.version ||
        state.savedVersion !== state.version ||
        !(await hasOriginalBytes())
      )
        return false
      return { editedVersion: edited.version, savedVersion: state.savedVersion }
    },
    'undo and save exact original bytes',
    60000,
  )
}
