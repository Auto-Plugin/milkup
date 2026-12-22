import { imageResponse } from './test/image-response'
import { createPluginWorkspaceBroker } from '@milkup/plugin'
import type { ImagePreviewOptions } from '@milkup/view-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createDesktopWorkspaceAdapter, type WorkspaceInvoke } from './plugin-workspace-service'

type Preview = Omit<ImagePreviewOptions, 'document'>
const file = (id: string, relativePath: string) => ({
  id,
  name: relativePath.split('/').at(-1)!,
  relativePath,
  kind: 'file' as const,
})
const root = { id: 'root-1', key: 'folder-key', label: '笔记' }
const picture = imageResponse({ width: 8, height: 4 })
const click = { gesture: 'trusted' }
const tick = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve()
}
beforeEach(() => {
  let id = 0
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:preview-${++id}`)
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
})

async function setup() {
  const read = vi.fn(async (_args?: Record<string, unknown>): Promise<unknown> => picture)
  const invoke = vi.fn(
    async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
      if (command === 'workspace_create_scope') return 'scope'
      if (command === 'workspace_choose_root') return root
      if (command === 'workspace_refresh_root') return { ...root, id: 'new-root' }
      if (command === 'workspace_list_children')
        return {
          entries:
            args?.rootId === 'root-2'
              ? [file('alien', '相册/3.jpg')]
              : [
                  file('ten', '相册/10.webp'),
                  file('one', '相册/1.svg'),
                  file('two', '相册/2.JPG'),
                  file('nested', '相册/sub/4.gif'),
                  file('aside', '相册二/5.bmp'),
                  file('doc', '相册/picture.png.md'),
                ],
          nextCursor: null,
        }
      if (command === 'workspace_resolve_entry') return file('fresh', String(args?.relativePath))
      if (command === 'workspace_read_image') return read(args)
      if (command.startsWith('workspace_release_')) return
      throw new Error(command)
    },
  )
  const openDocument = vi.fn(async () => ({ status: 'cancelled' as const }))
  const openImage = vi.fn((_preview: Preview) => true)
  const imageError = vi.fn()
  const service = createDesktopWorkspaceAdapter({
    invoke: invoke as WorkspaceInvoke,
    openDocument,
    openImage,
    imageError,
  })
  const broker = createPluginWorkspaceBroker({
    manifest: { id: 'test', name: 'Test', version: '1.0.0', permissions: ['workspace:read'] },
    adapter: service.adapter,
    consumeGesture: (proof) => proof === click.gesture,
    onDispose: service.dispose,
  })
  await broker.chooseRoot(click)
  await broker.listChildren(root.id)
  const preview = (index: number) => openImage.mock.calls[index]![0]
  const navigate = async (index: number, direction: 'previous' | 'next') => {
    const item = preview(index)
    item.onClose()
    item[direction]!()
    await tick()
  }
  return { broker, service, invoke, read, openDocument, openImage, imageError, preview, navigate }
}

it('requires a click and a granted file ID, and never returns bytes or paths to the plugin', async () => {
  const f = await setup()
  await expect(f.broker.requestOpen('one')).rejects.toMatchObject({ code: 'gesture-required' })
  await expect(f.broker.requestOpen('missing', click)).rejects.toMatchObject({
    code: 'invalid-token',
  })
  expect(f.read).not.toHaveBeenCalled()
  await expect(f.broker.requestOpen('one', click)).resolves.toEqual({ status: 'opened' })
  expect(f.read).toHaveBeenCalledWith({ scopeId: 'scope', anchorId: 'one', fileId: 'one' })
  expect(f.preview(0)).toMatchObject({
    fileName: '1.svg',
    resource: { url: 'blob:preview-1', mimeType: 'image/png' },
  })
  expect(f.openDocument).not.toHaveBeenCalled()
  expect(f.invoke.mock.calls.some(([command]) => command.startsWith('workspace_prepare'))).toBe(
    false,
  )
  f.preview(0).onClose()
  await tick()
  await f.broker.requestOpen('doc', click)
  expect(f.openDocument).toHaveBeenCalledTimes(1)
  f.broker.dispose()
})

it('wraps only among granted siblings of the clicked root and uses the fresh anchor ID', async () => {
  const f = await setup()
  await f.service.adapter.listChildren('root-2')
  const fresh = await f.broker.resolveEntry(root.id, '相册/1.svg')
  await f.broker.requestOpen(fresh!.id, click)
  await f.navigate(0, 'previous')
  await f.navigate(1, 'next')
  await f.navigate(2, 'next')
  await f.navigate(3, 'next')
  expect(f.read.mock.calls.map(([args]) => args)).toEqual(
    ['fresh', 'ten', 'fresh', 'two', 'ten'].map((fileId) => ({
      scopeId: 'scope',
      anchorId: 'fresh',
      fileId,
    })),
  )
  f.preview(4).onClose()
  await tick()
  f.preview(4).next!()
  f.preview(0).previous!()
  expect(f.read).toHaveBeenCalledTimes(5)
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(5)
  expect(f.openDocument).not.toHaveBeenCalled()
  f.broker.dispose()
})

it.each(['release', 'refresh', 'dispose'])(
  'closes an active image and cancels stale navigation on %s',
  async (action) => {
    const f = await setup()
    await f.broker.requestOpen('one', click)
    const preview = f.preview(0)
    if (action === 'release') await f.broker.releaseRoot(root.id)
    else if (action === 'refresh') await f.broker.refreshRoot(root.id)
    else f.broker.dispose()
    expect(preview.signal.aborted).toBe(true)
    preview.onClose()
    preview.next!()
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1)
    expect(f.read).toHaveBeenCalledTimes(1)
    f.broker.dispose()
  },
)

it('discards a late bitmap after cancellation and never allocates a URL', async () => {
  const f = await setup()
  const controller = new AbortController()
  let finish!: () => void
  f.read.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = () => resolve(picture)
    }),
  )
  const pending = f.broker.requestOpen('one', { ...click, signal: controller.signal })
  await tick()
  expect(f.read).toHaveBeenCalledOnce()
  controller.abort()
  finish()
  await expect(pending).rejects.toMatchObject({ code: 'aborted' })
  expect(URL.createObjectURL).not.toHaveBeenCalled()
  expect(f.openImage).not.toHaveBeenCalled()
  f.broker.dispose()
})

it('fails closed on undecoded SVG, bad metadata, inaccessible files and rejected previews', async () => {
  const f = await setup()
  f.read
    .mockResolvedValueOnce(imageResponse({ mimeType: 'image/svg+xml' }))
    .mockResolvedValueOnce(imageResponse({ width: 50000 }))
    .mockRejectedValueOnce(new Error('/private/notes/secret.jpg'))
  for (let i = 0; i < 3; i++) {
    await expect(f.broker.requestOpen('one', click)).rejects.toMatchObject({
      code: 'unavailable',
      message: 'Workspace operation failed: unavailable',
    })
  }
  expect(URL.createObjectURL).not.toHaveBeenCalled()
  f.openImage.mockReturnValueOnce(false)
  await expect(f.broker.requestOpen('nested', click)).resolves.toEqual({ status: 'cancelled' })
  expect(f.preview(0).next).toBeUndefined()
  expect(f.preview(0).previous).toBeUndefined()
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1)
  expect(f.openDocument).not.toHaveBeenCalled()
  f.broker.dispose()
})

it('reports a failed navigation once without exposing the filesystem error', async () => {
  const f = await setup()
  await f.broker.requestOpen('one', click)
  f.read.mockRejectedValueOnce(new Error('/private/root/2.JPG'))
  await f.navigate(0, 'next')
  expect(f.imageError.mock.calls).toEqual([[]])
  expect(f.preview(0).signal.aborted).toBe(true)
  expect(f.openDocument).not.toHaveBeenCalled()
  f.broker.dispose()
})
