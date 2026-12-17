import { PluginWorkspaceError, type PluginWorkspaceEntry } from '@milkup/plugin'
import type { ImagePreviewOptions, ResolvedImageResource } from '@milkup/view-dom'
import { validInlineImage, type InlineImage } from './inline-image'
import type { WorkspaceInvoke } from './plugin-workspace-service'

export interface WorkspaceImageOptions {
  readonly openImage?: (options: Omit<ImagePreviewOptions, 'document'>) => boolean
  readonly imageError?: () => void
}

interface ImageFile {
  readonly rootId: string
  readonly directory: string
  readonly id: string
  readonly name: string
}

function previewResource(image: InlineImage): ResolvedImageResource {
  if (!validInlineImage(image)) throw new PluginWorkspaceError('unavailable')
  const { mimeType, width, height } = image
  const url = URL.createObjectURL(new Blob([Uint8Array.from(image.data)], { type: mimeType }))
  return { url, mimeType, width, height, dispose: () => URL.revokeObjectURL(url) }
}

/** Only entries already granted to this workspace may become gallery siblings.
 * The native reader rechecks the original clicked ID and the selected ID on every step. */
export function createWorkspaceImages(invoke: WorkspaceInvoke, options: WorkspaceImageOptions) {
  const files = new Map<string, ImageFile>()
  let current: { rootId: string; cancel(): void } | undefined

  function remember(rootId: string, entries: readonly PluginWorkspaceEntry[]) {
    for (const entry of entries) {
      if (entry.kind !== 'file' || !/\.(?:png|jpe?g|gif|webp|bmp|svg)$/i.test(entry.name)) continue
      const directory = entry.relativePath.slice(0, entry.relativePath.lastIndexOf('/') + 1)
      if (entry.relativePath !== directory + entry.name || /[\\/]/.test(entry.name))
        throw new PluginWorkspaceError('invalid-path')
      files.set(entry.id, { rootId, directory, id: entry.id, name: entry.name })
    }
  }

  async function preview(scopeId: string, anchor: ImageFile, signal: AbortSignal) {
    const present = options.openImage
    if (!present) throw new PluginWorkspaceError('unavailable')
    const siblings = new Map<string, ImageFile>()
    for (const entry of files.values())
      if (entry.rootId === anchor.rootId && entry.directory === anchor.directory)
        siblings.set(entry.name, entry)
    // Resolving a recent file can issue a second ID for an already listed item.
    siblings.set(anchor.name, anchor)
    const order = new Intl.Collator(undefined, { numeric: true })
    const items = [...siblings.values()].sort((a, b) => order.compare(a.name, b.name))

    current?.cancel()
    const controller = new AbortController()
    const cancel = () => {
      if (current?.cancel === cancel) current = undefined
      controller.abort()
    }
    current = { rootId: anchor.rootId, cancel }
    const active = () => {
      if (controller.signal.aborted) throw new DOMException('工作区预览已取消', 'AbortError')
    }
    const show = async (index: number): Promise<boolean> => {
      active()
      const item = items[index]!
      const image = await invoke<InlineImage>('workspace_read_image', {
        scopeId,
        anchorId: anchor.id,
        fileId: item.id,
      })
      active()
      const resource = previewResource(image)
      let closed = false
      let navigating = false
      const close = () => {
        if (closed) return
        closed = true
        controller.signal.removeEventListener('abort', close)
        resource.dispose()
        // The viewer closes its current lease before invoking a navigation callback.
        queueMicrotask(() => {
          if (!navigating) cancel()
        })
      }
      const move = (delta: number) => {
        if (!closed || navigating || controller.signal.aborted) return
        navigating = true
        void show((index + delta + items.length) % items.length).then(
          (opened) => {
            if (!opened) cancel()
          },
          () => {
            if (controller.signal.aborted) return
            cancel()
            options.imageError?.()
          },
        )
      }
      controller.signal.addEventListener('abort', close, { once: true })
      let opened = false
      try {
        opened = present({
          resource,
          signal: controller.signal,
          onClose: close,
          fileName: item.name,
          alt: item.name,
          ...(items.length > 1 ? { previous: () => move(-1), next: () => move(1) } : {}),
        })
        return opened
      } finally {
        if (!opened) close()
      }
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      if (signal.aborted) cancel()
      const opened = await show(items.indexOf(anchor))
      return { status: opened ? ('opened' as const) : ('cancelled' as const) }
    } catch (error) {
      active()
      cancel()
      if (error instanceof PluginWorkspaceError) throw error
      throw new PluginWorkspaceError('unavailable')
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  return {
    remember,
    open(scopeId: string, fileId: string, signal: AbortSignal) {
      const file = files.get(fileId)
      return file ? preview(scopeId, file, signal) : undefined
    },
    retire(rootId: string) {
      if (current?.rootId === rootId) current.cancel()
      for (const [id, entry] of files) if (entry.rootId === rootId) files.delete(id)
    },
    dispose() {
      current?.cancel()
      files.clear()
    },
  }
}
