import assert from 'node:assert/strict'
import test from 'node:test'
import {
  focusOutlineEditor,
  outlineArchiveStaged,
  undoAndSaveOutline,
} from '../helpers/native-outline.mjs'

test('staging waits for the selected archive and never accepts stale or removed entries', () => {
  const path = '/fixture/outline.milkup-plugin'
  const active = { sourcePath: path }
  const other = { sourcePath: 'bundled:old' }
  assert.equal(outlineArchiveStaged(undefined, path), false)
  assert.equal(outlineArchiveStaged({}, path), false)
  assert.equal(outlineArchiveStaged({ active, tombstone: true }, path), false)
  assert.equal(outlineArchiveStaged({ active, pending: { generation: other } }, path), false)
  assert.equal(outlineArchiveStaged({ active: other, pending: { generation: active } }, path), true)
  assert.equal(outlineArchiveStaged({ active }, path), true)
})

test('editor focus uses native region traversal only when necessary and fails if unreachable', async () => {
  const keys = []
  let reachable = true
  const app = {
    execute: async () => reachable && keys.length === 2,
    key: async (key) => keys.push(key),
  }
  await focusOutlineEditor(app)
  await focusOutlineEditor(app)
  assert.deepEqual(keys, ['F6', 'F6'])
  reachable = false
  await assert.rejects(focusOutlineEditor(app), /full F6 cycle/)
  assert.deepEqual(keys, Array(7).fill('F6'))
})

test('unchanged disk bytes alone cannot prove a completed save of the undo revision', async () => {
  const path = '/fixture/outline.md'
  const edited = { path, version: 4, savedVersion: 3, dirty: true, saving: false }
  const saved = { ...edited, version: 5, savedVersion: 5, dirty: false }
  const keys = []
  let state = edited
  let matches = true
  const app = {
    probe: async () => state,
    key: async (key) => keys.push(key),
    async until(check) {
      for (const invalid of [
        edited,
        { ...saved, version: 4, savedVersion: 4 },
        { ...saved, saving: true },
        { ...saved, dirty: true },
        { ...saved, savedVersion: 3 },
        { ...saved, path: 'other.md' },
      ]) {
        state = invalid
        assert.equal(await check(), false)
      }
      state = saved
      matches = false
      assert.equal(await check(), false)
      matches = true
      return check()
    },
  }
  assert.deepEqual(await undoAndSaveOutline(app, path, async () => matches), {
    editedVersion: 4,
    savedVersion: 5,
  })
  assert.deepEqual(keys, ['ctrl+z', 'ctrl+s'])
  await assert.rejects(
    undoAndSaveOutline(app, path, async () => true),
    /pending edit/,
  )
  assert.equal(keys.length, 2)
})
