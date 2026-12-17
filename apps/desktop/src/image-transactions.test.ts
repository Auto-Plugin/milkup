import { describe, expect, it, vi } from 'vitest'
import { EditorState, MemoryDocumentSource, MemoryTextDocument, Selection } from '@milkup/core'
import { createDesktopEditingService } from './editing-service'
import { createDesktopResourceService, type DesktopResourceTransport } from './resource-service'
import { parseImageUpload } from './image-upload'

const upload = {
  endpoint: 'https://example.test/new',
  method: 'PUT',
  bodyType: 'application/json',
  fileField: 'image',
  responseUrlPath: 'data.url',
  headers: { Authorization: 'test-only' },
  extraBody: { test: true },
} as const

function desktop() {
  let state = new EditorState({
    doc: new MemoryTextDocument('前后'),
    selection: Selection.cursor(1),
  })
  let version = 0
  let source = new MemoryDocumentSource({ documentId: 'draft', document: state.doc, version })
  const identity = {}
  const current = () => ({
    identity,
    source,
    documentId: 'draft',
    version,
    selection: state.selection,
    selectionRevision: version,
    saveLocationGeneration: 0,
    readonly: false,
    busy: false,
    mode: 'memory' as const,
  })
  const ensureDocumentSaved = vi.fn(async () => false)
  const confirmUpload = vi.fn(async () => upload as typeof upload | undefined)
  const bytes = 'A'.repeat(131072)
  const urls = ['data:image/png;base64,' + bytes, 'data:image/gif;base64,R0lG']
  const picks = [
    { id: 's0', name: 'screenshot.png', mimeType: 'image/png', sizeBytes: 98304 },
    { id: 's1', name: 'sample.gif', mimeType: 'image/gif', sizeBytes: 3 },
  ]
  let remote = false
  const invoke = vi.fn(async (command: string, args: Record<string, unknown>) => {
    if (command === 'resources_choose_image') return picks
    if (command === 'resources_choose_image_folder') return 'opaque-folder'
    if (
      command === 'resources_embed_image' ||
      command === 'resources_upload_image' ||
      command === 'resources_stage_image'
    ) {
      const index = Number(String(args.sourceId).slice(1))
      const asset = {
        id: 'a' + index,
        relativePath:
          command === 'resources_upload_image'
            ? 'https://example.test/img.png'
            : command === 'resources_stage_image'
              ? 'file:///home/user/img.png'
              : urls[index],
        width: 3,
        height: 2,
        mimeType: picks[index]!.mimeType,
      }
      if (command === 'resources_stage_image') return { id: 'tx' + index, assets: [asset] }
      return asset
    }
    if (command === 'resources_fetch_image')
      return { data: [1, 2, 3], width: 1, height: 1, mimeType: 'image/png' }
    return true
  })
  const resources = createDesktopResourceService({
    currentDocument: current,
    ensureDocumentSaved,
    confirmUpload,
    transport: invoke as DesktopResourceTransport,
    allowRemoteImage: () => remote,
  })
  const owner = resources.adapterForPlugin('milkup.images')
  const editing = createDesktopEditingService({
    current,
    runExclusive: (f) => f(),
    supportsAssets: true,
    materializeAssets: resources.materialize,
    commit: async (batch, guard) => {
      await resources.assertAssets(batch.snapshot, batch.assetIds ?? [])
      guard()
      resources.pinAssets(batch.assetIds ?? [])
      state = state.applyTransaction(batch)
      resources.acceptAssets(batch.assetIds ?? [])
      source = new MemoryDocumentSource({
        documentId: 'draft',
        document: state.doc,
        version: ++version,
      })
      return { documentId: 'draft', version }
    },
  }).adapterForPlugin('milkup.images').adapter
  const choose = async (destination: 'base64' | 'folder' | 'upload') => {
    const intent = await owner.adapter.prepareDocument({ destination })
    if (intent.status !== 'ready') throw Error('cancelled')
    return owner.adapter.choose(intent.id)
  }
  return {
    editing,
    resources,
    invoke,
    owner,
    choose,
    current,
    picks,
    urls,
    ensureDocumentSaved,
    confirmUpload,
    state: () => state,
    remote: (value: boolean) => {
      remote = value
    },
  }
}

describe('host asset materialization and destination ownership', () => {
  it('inserts a multi-image draft at once without leaking bytes into the worker, and can insert again on a long line', async () => {
    const f = desktop()
    const source = await f.choose('base64')
    expect(source?.additionalIds).toEqual(['s1'])
    expect(f.ensureDocumentSaved).not.toHaveBeenCalled()
    const snapshot = await f.editing.capture({ extent: 'insertion' })
    const assets = []
    for (const sourceId of [source!.id, ...source!.additionalIds!]) {
      assets.push(
        await f.owner.adapter.stage(
          { sourceId, snapshotId: snapshot.id, strategy: 'base64' },
          snapshot,
        ),
      )
    }
    expect(JSON.stringify(assets)).not.toContain('data:image')
    const insert = '![图](' + assets[0]!.reference + ' "title")\n![](' + assets[1]!.reference + ')'
    const cursor = insert.length
    await f.editing.apply({
      snapshotId: snapshot.id,
      assetIds: assets.map((a) => a.id),
      changes: [{ from: 0, to: 0, insert }],
      selection: { anchor: cursor, head: cursor },
    })
    const text = '前![图](' + f.urls[0] + ' "title")\n![](' + f.urls[1] + ')后'
    expect(f.state().doc.text).toBe(text)
    expect(f.state().selection.main.head).toBe(text.length - 1)
    expect(f.state().undo().doc.text).toBe('前后')
    expect(f.state().undo().redo().doc.text).toBe(text)
    const window = vi.spyOn(f.current().source, 'readLineWindow')
    const second = await f.editing.capture({ extent: 'insertion' })
    expect(second.text).toBe('')
    expect(window).not.toHaveBeenCalled()
    await f.editing.apply({ snapshotId: second.id, changes: [{ from: 0, to: 0, insert: '新图' }] })
    expect(f.state().doc.text.endsWith('新图后')).toBe(true)
    f.owner.dispose()
    expect(f.invoke.mock.calls.map(([name]) => name)).not.toContain('resources_abort')
  })

  it('binds a chosen directory and rejects a mismatched destination, missing token or duplicate token', async () => {
    const f = desktop()
    const source = (await f.choose('folder'))!
    const snapshot = await f.editing.capture({ extent: 'insertion' })
    const request = { sourceId: source.id, snapshotId: snapshot.id }
    await expect(
      f.owner.adapter.stage({ ...request, strategy: 'base64' }, snapshot),
    ).rejects.toMatchObject({ code: 'invalid-token' })
    const asset = await f.owner.adapter.stage({ ...request, strategy: 'folder' }, snapshot)
    expect(f.invoke).toHaveBeenCalledWith(
      'resources_stage_image',
      expect.objectContaining({ policy: { folder: 'opaque-folder' } }),
    )
    expect(asset.reference).not.toContain('file:')
    for (const insert of [
      'abc',
      '![](milkup-asset:other)',
      '![](' + asset.reference + ')![](' + asset.reference + ')',
    ]) {
      const cursor = insert.length
      expect(() =>
        f.resources.materialize(snapshot, {
          snapshotId: snapshot.id,
          assetIds: [asset.id],
          changes: [{ from: 0, to: 0, insert }],
          selection: { anchor: cursor, head: cursor },
        }),
      ).toThrow()
    }
    f.owner.dispose()
    expect(f.invoke).toHaveBeenCalledWith('resources_abort', { transactionId: 'tx0' })
    expect(f.invoke).toHaveBeenCalledWith('resources_release_source', { sourceId: 's1' })
  })

  it('a cancelled upload releases every granted image before any upload', async () => {
    const f = desktop()
    f.confirmUpload.mockResolvedValueOnce(undefined)
    expect(await f.choose('upload')).toBeNull()
    expect(f.confirmUpload).toHaveBeenCalledWith(2, undefined)
    expect(f.invoke.mock.calls.filter(([op]) => op === 'resources_release_source')).toHaveLength(2)
    expect(f.invoke.mock.calls.map(([op]) => op)).not.toContain('resources_upload_image')
  })
  it('does not expose host headers or signed URLs in the asset or source contract', async () => {
    const f = desktop()
    const source = (await f.choose('upload'))!
    const snapshot = await f.editing.capture({ extent: 'insertion' })
    const asset = await f.owner.adapter.stage(
      { sourceId: source.id, snapshotId: snapshot.id, strategy: 'upload' },
      snapshot,
    )
    expect(f.invoke).toHaveBeenCalledWith(
      'resources_upload_image',
      expect.objectContaining({ config: upload }),
    )
    expect(JSON.stringify({ source, asset })).not.toMatch(/example\.test|test-only|Authorization/)
    f.owner.dispose()
  })
  it('rejects excessive inline batches before any edit', async () => {
    const f = desktop()
    f.picks[0]!.sizeBytes = 1_500_000
    await expect(f.choose('base64')).rejects.toMatchObject({ code: 'too-large' })
    expect(f.invoke.mock.calls.filter(([op]) => op === 'resources_release_source')).toHaveLength(2)
    expect(f.state().doc.text).toBe('前后')
  })
  it('only previews public HTTPS via explicit opt-in and withdraws clipboard access after revocation', async () => {
    const f = desktop()
    const url = 'https://example.test/remote.png'
    expect(await f.resources.resolveImage('draft', url)).toBeUndefined()
    f.remote(true)
    for (const address of [
      'https://token@host/a.png',
      'http://example.test/a.png',
      'file:///tmp/a.png',
      'data:text/html;base64,AAAA',
    ]) {
      expect(await f.resources.resolveImage('draft', address)).toBeUndefined()
    }
    expect(f.invoke).not.toHaveBeenCalled()
    const image = await f.resources.resolveImage('draft', url)
    expect(f.invoke).toHaveBeenCalledWith('resources_fetch_image', { url })
    expect(image?.clipboardBytes()).toEqual(Uint8Array.of(1, 2, 3))
    f.remote(false)
    expect(image?.clipboardBytes()).toBeUndefined()
    image?.dispose()
    f.remote(true)
    expect(image?.clipboardBytes()).toBeUndefined()
  })
  it('validates upload fields and does not repeat secrets in an error', () => {
    const form = new FormData()
    for (const [key, value] of Object.entries(upload))
      form.append(key, typeof value === 'string' ? value : JSON.stringify(value))
    expect(parseImageUpload(form)).toEqual(upload)
    for (const [key, value] of [
      ['headers', 'secret!'],
      ['headers', '{"host":"wrong"}'],
      ['fileField', 'test'],
      ['endpoint', 'http://localhost/'],
      ['method', 'DELETE'],
      ['extraBody', '[]'],
    ] as const) {
      const old = form.get(key)!
      form.set(key, value)
      expect(() => parseImageUpload(form)).toThrow()
      try {
        parseImageUpload(form)
      } catch (e) {
        expect(String(e)).not.toContain('secret!')
      }
      form.set(key, old)
    }
  })
})
