// Exact production reload function and bridge validation with a controlled native read.
// Run: node --test tests/native/external-reload-contract.test.mjs
// This is a race contract, not a native installed acceptance result.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import vm from 'node:vm'

const source = readFileSync('apps/desktop/src/main.ts', 'utf8')
const notices = readFileSync('apps/desktop/src/external-file-notice.ts', 'utf8')
const bridge = readFileSync('packages/tauri-bridge/src/session/document-session.ts', 'utf8')
const endings = readFileSync('packages/tauri-bridge/src/file/line-ending.ts', 'utf8')
function fn(text, name) {
  const at = text.indexOf('function ' + name + '(')
  assert(at >= 0, name + ' exists in production')
  const start = text.slice(Math.max(0, at - 6), at) === 'async ' ? at - 6 : at
  const end = text.indexOf('\n}', at)
  assert(end > at)
  return text.slice(start, end + 2)
}
const code = [
  source.includes('let externalReloadSequence = 0') ? 'let externalReloadSequence = 0' : '',
  fn(source, 'reloadExternalDocument'),
  fn(notices, 'blockedReloadNotice'),
  fn(bridge, 'recordFileReloadResult'),
  fn(bridge, 'assertReloadResultMatchesSession'),
  fn(bridge, 'freezeSession'),
  fn(endings, 'detectLineEnding'),
].join('\n')
function setup() {
  const reads = [],
    effects = []
  const c = {
    session: {
      documentId: 'A',
      documentVersion: 1,
      savedVersion: 1,
      dirty: false,
      file: { path: '/synthetic/a.md' },
      externalChangeState: 'modified-clean',
      diskSnapshotHash: 'old',
      readonly: false,
    },
    state: { doc: { text: 'ORIGINAL' } },
    importantNotice: false,
    view: {
      isComposing: false,
      compositionRevision: 0,
      inputDOM: { focus: () => effects.push('focus') },
    },
    fileService: {
      reloadFile: (admitted) =>
        new Promise((resolve, reject) => reads.push({ admitted, resolve, reject })),
    },
    EditorState: class {
      constructor(options) {
        Object.assign(this, options)
      }
    },
    MemoryTextDocument: class {
      constructor(text) {
        this.text = text
      }
    },
    scheduleLargeDocumentPreviewClose: () => effects.push('close-large'),
    metadataFromOpenFileResult: (r) => r,
    resolveDesktopOpenPolicy: (r) => {
      effects.push('open-policy')
      return r
    },
    recordRecentFile: (_recent, file) => {
      effects.push('recent')
      return [file]
    },
    recentFiles: [],
    watchCurrentFile: () => effects.push('watch'),
    applyEditorViewState: () => effects.push('paint'),
    renderSession: () => effects.push('render'),
    busy: false,
    saving: false,
    closeConfirmOpen: false,
    messages: { notices: { reloadCancelled: 'cancelled', reloadedExternal: 'reloaded' } },
    reloadLargeExternalDocument: async () => effects.push('large-reload'),
  }
  c.isDocumentBusy = () => c.busy
  c.isDocumentSaving = () => c.saving
  vm.createContext(c)
  vm.runInContext(stripTypeScriptTypes(code), c)
  const response = (text = 'EXTERNAL', overrides = {}) => ({
    documentId: 'A',
    file: { path: '/synthetic/a.md' },
    text,
    diskSnapshotHash: text,
    readonly: false,
    ...overrides,
  })
  return { c, reads, effects, response }
}
test('normal clean reload validates and commits native response', async () => {
  const f = setup(),
    p = f.c.reloadExternalDocument()
  f.reads[0].resolve(f.response('EXTERNAL\r\n'))
  await p
  assert.equal(f.c.state.doc.text, 'EXTERNAL\r\n')
  assert.equal(f.c.session.documentVersion, 2)
  assert.equal(f.c.session.savedVersion, 2)
  assert.equal(f.c.session.dirty, false)
  assert.equal(f.c.session.lineEnding, 'crlf')
  assert.deepEqual(f.effects, [
    'close-large',
    'open-policy',
    'recent',
    'watch',
    'paint',
    'render',
    'focus',
  ])
  assert.equal(f.c.session.diskSnapshotHash, 'EXTERNAL\r\n')
  assert.equal(f.c.session.externalChangeState, 'none')
  assert.equal(f.c.currentOpenPolicy.text, 'EXTERNAL\r\n')
  assert.equal(f.c.recentFiles[0].path, '/synthetic/a.md')
})
test('edits after admission survive; original bridge must never run on stale session', async () => {
  const f = setup(),
    p = f.c.reloadExternalDocument()
  f.c.state = { doc: { text: 'UNSAVED-UNIQUE' } }
  f.c.session = { ...f.c.session, documentVersion: 2, dirty: true, externalChangeState: 'conflict' }
  const state = f.c.state,
    session = f.c.session
  f.reads[0].resolve(f.response())
  await p
  assert.equal(f.c.state, state)
  assert.equal(f.c.session, session)
  assert(!f.effects.includes('paint'))
  assert(!f.effects.includes('focus'))
})
test('late read cannot overwrite another document or steal its focus/notice', async () => {
  const f = setup(),
    p = f.c.reloadExternalDocument()
  f.c.state = { doc: { text: 'DOCUMENT-B-UNSAVED' } }
  f.c.session = { ...f.c.session, documentId: 'B', file: { path: '/synthetic/b.md' }, dirty: true }
  f.c.notice = 'document-B-notice'
  const state = f.c.state,
    session = f.c.session
  f.reads[0].resolve(f.response())
  await p
  assert.equal(f.c.state, state)
  assert.equal(f.c.session, session)
  assert.equal(f.c.notice, 'document-B-notice')
  assert.deepEqual(f.effects, [])
})
for (const condition of [
  'version',
  'document',
  'path',
  'snapshot',
  'composing',
  'composition-cancelled',
  'dirty',
  'external',
  'view',
  'busy',
  'saving',
  'close',
]) {
  test('admission invalidated during native read: ' + condition, async () => {
    const f = setup(),
      p = f.c.reloadExternalDocument()
    if (condition === 'version') f.c.session = { ...f.c.session, documentVersion: 2 }
    if (condition === 'document') f.c.state = { doc: { text: 'NEW-DOCUMENT-OBJECT' } }
    if (condition === 'path')
      f.c.session = { ...f.c.session, file: { path: '/synthetic/renamed.md' } }
    if (condition === 'snapshot') f.c.session = { ...f.c.session, diskSnapshotHash: 'saved-later' }
    if (condition === 'composing') f.c.view.isComposing = true
    if (condition === 'composition-cancelled') f.c.view.compositionRevision++
    if (condition === 'dirty') f.c.session = { ...f.c.session, dirty: true }
    if (condition === 'external')
      f.c.session = { ...f.c.session, externalChangeState: 'deleted-clean' }
    if (condition === 'view') f.c.view = undefined
    if (condition === 'busy') f.c.busy = true
    if (condition === 'saving') f.c.saving = true
    if (condition === 'close') f.c.closeConfirmOpen = true
    const state = f.c.state,
      session = f.c.session
    f.reads[0].resolve(f.response())
    await p
    assert.equal(f.c.state, state)
    assert.equal(f.c.session, session)
    assert(!f.effects.includes('paint'))
    assert(!f.effects.includes('focus'))
    if (condition === 'composing' || condition === 'composition-cancelled') {
      assert.equal(f.c.importantNotice, true)
      assert.match(f.c.notice, /^重新载入已取消/)
      assert.deepEqual(f.effects, ['render'])
    }
  })
}
test('selection-only state replacement does not cancel a valid reload', async () => {
  const f = setup(),
    p = f.c.reloadExternalDocument()
  f.c.state = { ...f.c.state, selection: { head: 1 } }
  f.reads[0].resolve(f.response())
  await p
  assert.equal(f.c.state.doc.text, 'EXTERNAL')
})
for (const reverse of [false, true])
  test('only newest admitted read commits; completion order ' + reverse, async () => {
    const f = setup(),
      first = f.c.reloadExternalDocument(),
      second = f.c.reloadExternalDocument()
    if (reverse) {
      f.reads[1].resolve(f.response('NEWEST'))
      await second
      f.reads[0].resolve(f.response('STALE'))
      await first
    } else {
      f.reads[0].resolve(f.response('STALE'))
      await first
      assert.equal(f.c.state.doc.text, 'ORIGINAL')
      f.reads[1].resolve(f.response('NEWEST'))
      await second
    }
    assert.equal(f.c.state.doc.text, 'NEWEST')
    assert.equal(f.effects.filter((e) => e === 'paint').length, 1)
  })
test('latest cancellation cannot resurrect an older read', async () => {
  const f = setup(),
    state = f.c.state,
    first = f.c.reloadExternalDocument(),
    second = f.c.reloadExternalDocument()
  f.reads[1].resolve(undefined)
  await second
  f.reads[0].resolve(f.response())
  await first
  assert.equal(f.c.state, state)
  assert.equal(f.c.notice, 'cancelled')
  assert(!f.effects.includes('paint'))
})
test('read rejection preserves editor and session', async () => {
  const f = setup(),
    state = f.c.state,
    session = f.c.session,
    p = f.c.reloadExternalDocument()
  f.reads[0].reject(new Error('native read failed'))
  await assert.rejects(p, /native read failed/)
  assert.equal(f.c.state, state)
  assert.equal(f.c.session, session)
})
for (const mismatch of [{ documentId: 'WRONG' }, { file: { path: '/synthetic/wrong.md' } }])
  test(
    'native identity rejection happens before any editor mutation: ' + JSON.stringify(mismatch),
    async () => {
      const f = setup(),
        state = f.c.state,
        session = f.c.session,
        p = f.c.reloadExternalDocument()
      f.reads[0].resolve(f.response('WRONG', mismatch))
      await assert.rejects(p, /does not match/)
      assert.equal(f.c.state, state)
      assert.equal(f.c.session, session)
      assert.deepEqual(f.effects, [], 'native identity validation precedes all commit side effects')
    },
  )
test('already dirty/conflicting document never admits a native reload', async () => {
  const f = setup()
  f.c.session = { ...f.c.session, dirty: true, externalChangeState: 'conflict' }
  const state = f.c.state
  await f.c.reloadExternalDocument()
  assert.equal(f.reads.length, 0)
  assert.equal(f.c.state, state)
  assert.equal(f.c.importantNotice, true)
  assert.match(f.c.notice, /请先另存为新文件/)
})

test('normal reload retains native readonly metadata and large-document routing', async () => {
  const f = setup(),
    p = f.c.reloadExternalDocument()
  f.reads[0].resolve(f.response('READONLY', { readonly: true }))
  await p
  assert.equal(f.c.session.readonly, true)
  const large = setup()
  large.c.view = undefined
  large.c.largeDocumentPreview = {}
  await large.c.reloadExternalDocument()
  assert.equal(large.reads.length, 0)
  assert.deepEqual(large.effects, ['large-reload'])
})

// The production function and fixture promises live in separate VM contexts.
const nextTurn = () => new Promise((resolve) => setImmediate(resolve))

function setupMemory() {
  const fixture = setup()
  const { c, effects } = fixture
  const editor = {
    ...c.view,
    hasPendingComposition: false,
    flushPendingEdits: () => Promise.resolve(),
  }
  c.view = undefined
  c.sourceView = editor
  c.largeDocumentPreview = undefined
  c.document = { hasFocus: () => true, activeElement: editor.inputDOM }
  c.resetDocumentView = () => {
    c.sourceView = undefined
    effects.push('retire')
  }
  c.resolveDesktopMemoryViewportFallbackPolicy = (metadata) => {
    effects.push('memory-policy')
    return metadata
  }
  c.focusActiveView = () => effects.push('new-focus')
  c.showPendingCompositionNotice = () => effects.push('pending-composition')
  c.state = { ...c.state, history: ['old'], selection: { head: 4 } }
  return { ...fixture, editor }
}

test('memory viewport reload retires the old range and history and keeps workspace identity', async () => {
  const { c, reads, effects, response } = setupMemory()
  const documentId = 'file:' + c.session.file.path
  c.session = { ...c.session, documentId }
  const pending = c.reloadExternalDocument()
  await nextTurn()
  assert.equal(reads[0].admitted, c.session)
  reads[0].resolve(response('CLEAN\r\n', { documentId, readonly: true }))
  await pending
  assert.equal(c.session.documentId, documentId)
  assert.equal(c.session.documentVersion, 2)
  assert.equal(c.session.savedVersion, 2)
  assert.equal(c.session.readonly, true)
  assert.equal(c.session.lineEnding, 'crlf')
  assert.equal(c.session.externalChangeState, 'none')
  assert.equal(c.state.doc.text, 'CLEAN\r\n')
  assert.equal(c.state.history, undefined)
  assert.equal(c.state.selection, undefined)
  assert.deepEqual(effects, [
    'retire',
    'close-large',
    'memory-policy',
    'recent',
    'watch',
    'paint',
    'render',
    'new-focus',
  ])
})

for (const beforeRead of [true, false]) {
  test(
    'memory viewport drains accepted typing ' + (beforeRead ? 'before' : 'during') + ' read',
    async () => {
      const { c, editor, reads, effects, response } = setupMemory()
      let drains = 0
      const local = { doc: { text: 'LOCAL' } }
      editor.flushPendingEdits = async () => {
        if (++drains === (beforeRead ? 1 : 2)) {
          c.state = local
          c.session = { ...c.session, dirty: true, externalChangeState: 'conflict' }
        }
      }
      const pending = c.reloadExternalDocument()
      await nextTurn()
      assert.equal(reads.length, beforeRead ? 0 : 1)
      if (!beforeRead) reads[0].resolve(response())
      await pending
      assert.equal(c.state, local)
      assert.equal(c.sourceView, editor)
      assert.equal(c.session.externalChangeState, 'conflict')
      assert.deepEqual(effects, ['render'])
    },
  )
}

for (const condition of ['active', 'queued', 'cancelled', 'dirty', 'busy', 'saving', 'close']) {
  test('memory viewport invalidates a read on ' + condition, async () => {
    const { c, editor, reads, effects, response } = setupMemory()
    const state = c.state
    const pending = c.reloadExternalDocument()
    await nextTurn()
    if (condition === 'active') editor.isComposing = true
    if (condition === 'queued') editor.hasPendingComposition = true
    if (condition === 'cancelled') editor.compositionRevision++
    if (condition === 'dirty') c.session = { ...c.session, dirty: true }
    if (condition === 'busy') c.busy = true
    if (condition === 'saving') c.saving = true
    if (condition === 'close') c.closeConfirmOpen = true
    reads[0].resolve(response())
    await pending
    assert.equal(c.state, state)
    assert.equal(c.sourceView, editor)
    assert.deepEqual(effects, ['render'])
  })
}

test('memory viewport rejects a queued IME commit and a conflict before reading', async () => {
  const { c, editor, reads, effects } = setupMemory()
  editor.hasPendingComposition = true
  await c.reloadExternalDocument()
  assert.deepEqual(effects, ['pending-composition'])
  editor.hasPendingComposition = false
  c.session = { ...c.session, dirty: true, externalChangeState: 'conflict' }
  await c.reloadExternalDocument()
  assert.match(c.notice, /请先另存为新文件/)
  assert.equal(reads.length, 0)
  assert.equal(c.sourceView, editor)
})

for (const failed of [false, true]) {
  test(
    'same-id replacement owns focus and notice after a stale memory read, failure=' + failed,
    async () => {
      const { c, editor, reads, effects, response } = setupMemory()
      const state = c.state
      const pending = c.reloadExternalDocument()
      await nextTurn()
      c.sourceView = { ...editor }
      c.notice = 'new owner'
      if (failed) reads[0].reject(new Error('old native read failed'))
      else reads[0].resolve(response())
      await pending
      assert.equal(c.state, state)
      assert.equal(c.notice, 'new owner')
      assert.deepEqual(effects, [])
    },
  )
}

test('memory viewport validates path before retiring the old view', async () => {
  const { c, editor, reads, effects, response } = setupMemory()
  const state = c.state
  const pending = c.reloadExternalDocument()
  await nextTurn()
  reads[0].resolve(response('OTHER', { file: { path: '/synthetic/other.md' } }))
  await assert.rejects(pending, /does not match/)
  assert.equal(c.state, state)
  assert.equal(c.sourceView, editor)
  assert.deepEqual(effects, [])
})

test('only the newest memory read commits and leaves focus in the search field', async () => {
  const { c, reads, effects, response } = setupMemory()
  const first = c.reloadExternalDocument()
  await nextTurn()
  const second = c.reloadExternalDocument()
  await nextTurn()
  c.document.activeElement = { name: 'search' }
  reads[1].resolve(response('LATEST'))
  await second
  reads[0].resolve(response('STALE'))
  await first
  assert.equal(c.state.doc.text, 'LATEST')
  assert.equal(effects.filter((effect) => effect === 'retire').length, 1)
  assert(!effects.includes('focus'))
  assert(!effects.includes('new-focus'))
})

function setupNative() {
  const fixture = setupMemory()
  const { c, effects } = fixture
  c.largeDocumentPreview = { documentId: c.session.documentId }
  c.confirm = () => {
    effects.push('confirm')
    return false
  }
  const decision = readFileSync('apps/desktop/src/large-document-conflict.ts', 'utf8')
  vm.runInContext(
    stripTypeScriptTypes(
      [
        fn(source, 'reloadLargeExternalDocument'),
        fn(decision, 'getLargeExternalReloadDecision'),
      ].join('\n'),
    ),
    c,
  )
  return fixture
}

test('a queued native edit is included before deciding to discard an external conflict', async () => {
  const { c, editor, effects } = setupNative()
  editor.flushPendingEdits = async () => {
    effects.push('committed')
    c.session = { ...c.session, dirty: true, externalChangeState: 'conflict' }
  }
  await c.reloadExternalDocument()
  assert.deepEqual(effects, ['committed', 'confirm', 'render', 'new-focus'])
  assert.equal(c.session.dirty, true)
  assert.match(c.notice, /本地大文件编辑仍保留/)
})

for (const change of ['document', 'composition', 'save']) {
  test(
    'native reload releases its claim when a pending write overlaps a new ' + change,
    async () => {
      const { c, editor, effects } = setupNative()
      editor.flushPendingEdits = async () => {
        effects.push('committed')
        if (change === 'document') c.largeDocumentPreview = { documentId: 'B' }
        if (change === 'composition') editor.compositionRevision++
        if (change === 'save') c.saving = true
      }
      await c.reloadExternalDocument()
      assert.deepEqual(effects, ['committed'])
    },
  )
}
