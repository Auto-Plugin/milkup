// Node 24. Exercise only the desktop decisions and a state-only projection
// of the binding setter. No UI, events, input service, file service or plugins.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import vm from 'node:vm'

const baseline = process.argv.includes('--baseline')
function source(path) {
  const data = baseline
    ? execFileSync('git', ['show', '0a7572cd8c658a52d4efd667dff12eda11a53915:' + path], {
        encoding: 'utf8',
      })
    : readFileSync(path, 'utf8')
  return data.replaceAll('\r\n', '\n')
}
function section(text, start, end) {
  const from = text.indexOf(start)
  const to = text.indexOf(end, from)
  assert(from >= 0 && to > from, start)
  return text.slice(from, to + end.length)
}

const desktop = source('apps/desktop/src/main.ts')
const editor = source('packages/view-dom/src/editor-view.ts')
const methods = [
  'function refreshPluginContributionsInViews(',
  'async function reloadExternalDocument(',
  'async function reloadLargeExternalDocument(',
  ...(!baseline ? ['function showPendingCompositionNotice('] : []),
].map((signature) => section(desktop, signature, '\n}'))
const code = stripTypeScriptTypes(
  [
    'let externalReloadSequence = 0',
    ...methods,
    section(desktop, 'function compositionOwnsSelection(', '\n}'),
    'this.flush = ({' + section(desktop, '  flushEdits: async () => {', '\n  },') + '}).flushEdits',
    ...(!baseline
      ? [
          'class Bindings {',
          section(editor, '  setPluginContributions(', '\n  }'),
          '}',
          'view.setPluginContributions = Bindings.prototype.setPluginContributions',
        ]
      : []),
  ].join('\n'),
)

function fixture(composing = true, anchor = 6, head = 1) {
  const state = Object.freeze({
    doc: Object.freeze({ text: 'a😀bcde' }),
    selection: Object.freeze({ anchor, head }),
    history: Object.freeze([{}]),
  })
  const draft = Object.freeze({})
  const scope = {}
  const installed = { bindings: 'old', scope }
  const calls = { read: 0, replace: 0, remount: 0, focus: 0, refresh: 0, sync: 0, lock: 0 }
  const response = Promise.withResolvers()
  const view = {
    currentState: state,
    isComposing: composing,
    compositionRevision: 9,
    composition: draft,
    inputDOM: Object.freeze({ focus: () => calls.focus++ }),
    markdownParseState: { version: 4 },
    controlledRenderers: [{}],
    markdownSyntax: [{}],
    setDocumentPresentation() {},
    render() {
      calls.refresh++
    },
  }
  const host = {
    view,
    state,
    sourceView: undefined,
    largeDocumentPreview: undefined,
    session: {
      externalChangeState: 'modified-clean',
      documentId: 'a',
      documentVersion: 5,
      file: { path: 'synthetic' },
      dirty: false,
    },
    pendingCompositionNotice: 'pending',
    importantNotice: false,
    renderedNotice: undefined,
    renderSession() {
      host.renderedNotice = host.importantNotice ? host.notice : undefined
    },
    isDocumentBusy: () => false,
    isDocumentSaving: () => false,
    closeConfirmOpen: false,
    fileService: {
      getFileMetadata: async () => ({ sizeBytes: 8 }),
      openPath: async () => ({}),
      reloadFile: () => {
        calls.read++
        return response.promise
      },
    },
    recordFileReloadResult: (session) => session,
    EditorState: class {
      constructor({ doc }) {
        this.doc = doc
      }
    },
    MemoryTextDocument: class {},
    scheduleLargeDocumentPreviewClose() {},
    metadataFromOpenFileResult() {},
    resolveDesktopOpenPolicy: () => ({ useNativeLargeFile: false }),
    openDocumentResult() {
      calls.replace++
    },
    recentFiles: [],
    recordRecentFile() {},
    watchCurrentFile() {},
    applyEditorViewState() {
      calls.replace++
    },
    messages: { notices: { reloadedExternal: 'done' } },
    getLargeExternalReloadDecision: () => ({ kind: 'reload' }),
    createOpenStageTracker: () => ({ mark() {} }),
    isDeveloperDiagnosticsEnabled: () => false,
    setDocumentLoadingState({ phase }) {
      if (phase === 'indexing') calls.lock++
    },
    focusActiveView: () => calls.focus++,
    installedEditorBindings: new WeakMap([[view, installed]]),
    currentPresentationDocument: () => ({ identity: state.doc }),
    currentPresentationRendering: () => 'new',
    currentEditorPluginBindings: () => 'new',
    catalogReadyRefresh: { reset() {}, canRetain: () => false },
    desktopDocumentPresentation: { clear() {} },
    createDesktopDocumentPresentation() {},
    desktopPluginUi: { sync: () => calls.sync++ },
    desktopPluginManager: { state: () => ({ contributions: { markdownSyntax: [] } }) },
    createDesktopControlledRenderers: () => [],
    createEditorMarkdownParseState: (text, syntax, version) => {
      assert.equal(text, state.doc.text)
      assert.equal(syntax.length, 0)
      return { version }
    },
    resolvePluginContributionViewRefreshAction: () => 'recreate-editor',
    editorRoot: { contains: () => true },
    document: {},
    recreateEditorView() {
      calls.remount++
      host.view = {}
    },
  }
  vm.runInNewContext(code, host)
  function unchanged() {
    assert.equal(host.state, state)
    assert.equal(host.view, view)
    assert.equal(host.view.currentState.selection, state.selection)
    assert.equal(host.view.composition, draft)
    assert.equal(calls.focus + calls.replace + calls.remount, 0)
  }
  return { host, calls, installed, response, unchanged }
}

for (const [reason, anchor, head] of [
  ['changed', 6, 1],
  ['catalog-ready', 1, 6],
]) {
  const f = fixture(true, anchor, head)
  f.host.refreshPluginContributionsInViews(reason)
  assert.equal(f.calls.sync, 1)
  assert.equal(f.calls.remount, Number(baseline))
  if (!baseline) {
    f.unchanged()
    assert.equal(f.calls.refresh, 1)
    assert.equal(f.installed.bindings, 'new')
    assert.equal(f.host.view.markdownParseState.version, 5)
    assert.equal(f.host.view.controlledRenderers.length + f.host.view.markdownSyntax.length, 0)
  }
  console.log(reason, 'remount', f.calls.remount, 'in-place', f.calls.refresh)
}
for (const phase of [
  'before-read',
  'during-read',
  'cancelled',
  'selection-only',
  'idle',
  'retired',
  'committed',
]) {
  const f = fixture(phase === 'before-read')
  const pending = f.host.reloadExternalDocument()
  if (phase === 'during-read') f.host.view.isComposing = true
  if (phase === 'cancelled') f.host.view.compositionRevision++
  if (phase === 'selection-only')
    f.host.state = { ...f.host.state, selection: { anchor: 2, head: 2 } }
  if (phase === 'retired') f.host.view = {}
  if (phase === 'committed') f.host.session.dirty = true
  f.response.resolve({ text: 'other document', file: {} })
  await pending
  assert.equal(f.calls.read, Number(baseline || phase !== 'before-read'))
  const shouldApply =
    phase === 'idle' ||
    phase === 'selection-only' ||
    (baseline && (phase.endsWith('-read') || phase === 'cancelled'))
  assert.equal(f.calls.replace, Number(shouldApply))
  assert.equal(f.calls.focus, Number(shouldApply))
  if (!shouldApply && phase !== 'retired') f.unchanged()
  if (!baseline) {
    const cancelled = ['during-read', 'cancelled', 'committed'].includes(phase)
    if (cancelled) assert.match(f.host.renderedNotice, /^重新载入已取消/)
    else if (phase === 'before-read') assert.equal(f.host.renderedNotice, 'pending')
    else assert.equal(f.host.renderedNotice, undefined)
  }
  console.log(phase, 'read', f.calls.read, 'replace', f.calls.replace, 'focus', f.calls.focus)
}
for (const active of [true, false]) {
  const f = fixture()
  f.host.view = undefined
  f.host.largeDocumentPreview = {}
  f.host.sourceView = {
    isComposing: active,
    hasPendingComposition: true,
    async flushPendingEdits() {},
  }
  // Model an end accepted at the await boundary while the selection is
  // still owned by the source queue. No source operation is started.
  if (baseline && !active) await f.host.flush()
  else await assert.rejects(f.host.flush(), /pending/)
  await f.host.reloadExternalDocument()
  assert.equal(f.calls.lock, Number(baseline))
  assert.equal(f.calls.replace, Number(baseline))
  if (!baseline) assert.equal(f.calls.focus, 0)
  console.log(active ? 'source-active' : 'source-queued', 'loading-attempt', f.calls.lock > 0)
  f.host.sourceView.hasPendingComposition = f.host.sourceView.isComposing = false
  await f.host.flush()
}
const retry = fixture()
const original = retry.host.reloadExternalDocument()
retry.response.resolve({ text: 'other document', file: {} })
await original
retry.host.view.isComposing = false
await retry.host.reloadExternalDocument()
assert.equal(retry.calls.replace, baseline ? 2 : 1)
console.log('explicit retry after cancellation', retry.calls.replace)

if (!baseline) {
  const switched = fixture(false)
  switched.host.applyEditorViewState = () => {
    switched.host.view = undefined
    switched.host.sourceView = {}
  }
  const read = switched.host.reloadExternalDocument()
  switched.response.resolve({ text: 'new source', file: {} })
  await read
  assert.equal(switched.calls.focus, 1)
  console.log('reload to source view: active focus route')
}

const idle = fixture(false)
idle.host.refreshPluginContributionsInViews('changed')
assert.equal(idle.calls.remount, 1)
console.log('idle remount', idle.calls.remount)
