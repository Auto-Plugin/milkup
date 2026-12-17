import {
  PluginResourcesError,
  copyPluginResourcesAsset,
  copyPluginResourcesSource,
  type PluginEditingApplyRequest,
  type PluginEditingSnapshot,
  type PluginResourcesDestination,
  type PluginResourcesAsset,
  type PluginResourcesBrokerAdapter,
  type PluginResourcesOperationOptions,
  type PluginResourcesSource,
} from '@milkup/plugin'
import type { ImageUploadConfig, DraftImageChoice } from './image-upload'

export interface DesktopResourceDocument {
  readonly documentId: string
  readonly version: number
  readonly selectionRevision: number
  readonly saveLocationGeneration: number
  readonly path?: string
  readonly editable?: boolean
}
export interface DesktopResourceSaveTarget {
  readonly id: string
  readonly path: string
}
export interface DesktopResourceRelocation {
  readonly id: string
  readonly replacements: Readonly<Record<string, string>>
}
export type DesktopResourceTransport = <T>(
  command: string,
  args: Record<string, unknown>,
) => Promise<T>
export interface DesktopResourceServiceConfig {
  readonly currentDocument: () => DesktopResourceDocument
  readonly ensureDocumentSaved: () => Promise<boolean>
  readonly chooseDraftDestination?: (signal?: AbortSignal) => Promise<DraftImageChoice>
  readonly confirmUpload?: (
    count: number,
    signal?: AbortSignal,
  ) => Promise<ImageUploadConfig | undefined>
  readonly allowRemoteImage?: (url: string) => boolean
  readonly allowFileImages?: boolean
  readonly transport?: DesktopResourceTransport
  readonly onError?: (error: unknown) => void
}
interface Pending {
  readonly owner: symbol
  readonly document: DesktopResourceDocument
  readonly created: number
}
interface Intent extends Pending {
  readonly files?: readonly File[]
  readonly nativeDrop?: string
  readonly destination?: PluginResourcesDestination
  readonly draftChoice?: boolean
}
interface Source extends Pending {
  readonly source: PluginResourcesSource
  readonly destination?: PluginResourcesDestination
  readonly draftChoice?: boolean
  readonly upload?: ImageUploadConfig
  readonly folder?: string
}
interface Asset extends Pending {
  readonly asset: PluginResourcesAsset
  readonly transactionId?: string
  readonly snapshotId: string
  readonly destination?: string
}
interface NativePrepared {
  readonly id: string
  readonly assets: readonly {
    readonly id: string
    readonly relativePath: string
    readonly mimeType: string
    readonly width: number
    readonly height: number
  }[]
}
interface Paste {
  readonly owner: symbol
  readonly document: DesktopResourceDocument
  readonly files?: readonly File[]
  readonly nativeDrop?: string
  readonly pending?: Promise<readonly File[] | undefined>
  readonly cancel?: () => void
  readonly created: number
}
const maxBytes = 16 * 1024 * 1024
const timeout = 120_000
const allowedMimeTypes = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/bmp',
])
const importMimeTypes = new Set([...allowedMimeTypes, 'image/svg+xml'])
const maxInlineBytes = 1_500_000
const maxBatchBytes = 64 * 1024 * 1024
const usedPasteEvents = new WeakSet<Event>()

function failure(code: ConstructorParameters<typeof PluginResourcesError>[0]): never {
  throw new PluginResourcesError(code)
}
function active(options?: PluginResourcesOperationOptions): void {
  if (options?.signal?.aborted) failure('aborted')
}
function sameDocument(
  a: DesktopResourceDocument,
  b: DesktopResourceDocument,
  location = true,
): boolean {
  return (
    a.documentId === b.documentId &&
    a.version === b.version &&
    a.selectionRevision === b.selectionRevision &&
    (!location || a.saveLocationGeneration === b.saveLocationGeneration)
  )
}
function nativePaste(event: Event, files?: readonly File[]): boolean {
  try {
    const type = Object.getOwnPropertyDescriptor(Event.prototype, 'type')!.get!.call(event)
    const phase = Object.getOwnPropertyDescriptor(Event.prototype, 'eventPhase')!.get!.call(event)
    const trusted = (
      Object.getOwnPropertyDescriptor(Event.prototype, 'isTrusted')?.get ??
      Object.getOwnPropertyDescriptor(event, 'isTrusted')?.get
    )?.call(event)
    if (!phase || !trusted || usedPasteEvents.has(event)) return false
    let transfer: DataTransfer | null
    if (type === 'paste' && event instanceof ClipboardEvent) {
      transfer = Object.getOwnPropertyDescriptor(
        ClipboardEvent.prototype,
        'clipboardData',
      )?.get?.call(event)
    } else if (type === 'drop' && files && event instanceof DragEvent) {
      transfer = Object.getOwnPropertyDescriptor(DragEvent.prototype, 'dataTransfer')?.get?.call(
        event,
      )
    } else return false
    if (!transfer) return false
    if (files) {
      const supplied = Array.from(transfer.files).filter((file) => importMimeTypes.has(file.type))
      if (
        !files.length ||
        files.length !== supplied.length ||
        files.some((file, index) => file !== supplied[index])
      )
        return false
    } else if (
      transfer.files.length ||
      transfer.items.length ||
      transfer.types.length ||
      transfer.getData('text/plain') ||
      transfer.getData('text/html')
    )
      return false
    usedPasteEvents.add(event)
    return true
  } catch {
    return false
  }
}

/** Start the browser read synchronously while user activation is still live.
 * This helper returns bytes only to its host caller; it never grants authority. */
export async function readClipboardImagesWithinLease(
  read: () => Promise<readonly ClipboardItem[]>,
  verify: () => void,
  signal: AbortSignal,
): Promise<readonly File[] | undefined> {
  verify()
  if (signal.aborted) failure('aborted')
  let rejectAbort!: (error: unknown) => void
  const abort = () => rejectAbort(new PluginResourcesError('aborted'))
  const cancelled = new Promise<never>((_, reject) => {
    rejectAbort = reject
  })
  signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(abort, 10_000)
  try {
    // Deliberately no await, task scheduling, or prior operation before read().
    const reading = read()
    const items = await Promise.race([reading, cancelled])
    verify()
    if (signal.aborted) failure('aborted')
    if (items.length > 8) failure('too-large')
    const images = items.filter((item) => item.types.some((type) => importMimeTypes.has(type)))
    if (!images.length) return undefined
    const files: File[] = []
    let total = 0
    for (const item of images) {
      const mime = [...importMimeTypes].find((type) => item.types.includes(type))!
      const blob = await Promise.race([item.getType(mime), cancelled])
      verify()
      if (signal.aborted) failure('aborted')
      if (blob.type !== mime) failure('invalid-input')
      total += blob.size
      if (blob.size < 1 || blob.size > maxBytes || total > maxBatchBytes) failure('too-large')
      const extension =
        mime === 'image/jpeg'
          ? 'jpg'
          : mime === 'image/svg+xml'
            ? 'svg'
            : mime.slice('image/'.length)
      files.push(new File([blob], 'clipboard.' + extension, { type: mime }))
    }
    return files
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}

export function createDesktopResourceService(config: DesktopResourceServiceConfig) {
  const transport: DesktopResourceTransport =
    config.transport ??
    (async <T>(command: string, args: Record<string, unknown>) => {
      if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window))
        failure('unsupported')
      const { invoke } = await import('@tauri-apps/api/core')
      return invoke<T>(command, args)
    })
  const pastes = new Map<string, Paste>()
  const pluginOwners = new Map<string, symbol>()
  const pasteOwner = (pluginId: string): symbol => {
    const owner = pluginOwners.get(pluginId)
    if (!owner) failure('invalid-token')
    return owner
  }
  const intents = new Map<string, Intent>()
  const sources = new Map<string, Source>()
  const assets = new Map<string, Asset>()
  const relocations = new Set<string>()
  const pinned = new Set<string>()
  const deferredAborts = new Set<string>()
  const report = (error: unknown) => {
    try {
      config.onError?.(error)
    } catch {
      /* Reporting must never invalidate an accepted document commit. */
    }
  }
  const current = (): DesktopResourceDocument => Object.freeze({ ...config.currentDocument() })
  const check = (
    document: DesktopResourceDocument,
    options?: PluginResourcesOperationOptions,
  ): void => {
    active(options)
    if (config.currentDocument().editable === false) failure('readonly')
    if (!sameDocument(document, current())) failure('stale')
  }
  const fresh = (
    record: Pending,
    owner: symbol,
    options?: PluginResourcesOperationOptions,
  ): void => {
    if (record.owner !== owner) failure('invalid-token')
    if (Date.now() - record.created > timeout) failure('invalid-token')
    check(record.document, options)
  }
  const releaseDrop = async (id: string) => {
    await transport('resources_release_drop', { id }).catch(report)
  }
  function admitPaste() {
    for (const [id, paste] of pastes) {
      if (Date.now() - paste.created > timeout) {
        pastes.delete(id)
        paste.cancel?.()
      }
    }
    if (pastes.size >= 8) failure('busy')
  }
  async function abortOwned(id: string, owner?: symbol): Promise<void> {
    const paste = pastes.get(id)
    if (paste) {
      if (owner !== undefined && paste.owner !== owner) return
      pastes.delete(id)
      paste.cancel?.()
      return
    }
    const intent = intents.get(id)
    if (intent && (owner === undefined || intent.owner === owner)) {
      intents.delete(id)
      if (intent.nativeDrop) await releaseDrop(intent.nativeDrop)
      return
    }
    const source = sources.get(id)
    if (source && (owner === undefined || source.owner === owner)) {
      sources.delete(id)
      await transport('resources_release_source', { sourceId: source.source.id })
      return
    }
    const asset = assets.get(id)
    if (asset && (owner === undefined || asset.owner === owner)) {
      if (pinned.has(id)) {
        deferredAborts.add(id)
        return
      }
      deferredAborts.delete(id)
      assets.delete(id)
      if (asset.transactionId)
        await transport('resources_abort', { transactionId: asset.transactionId })
      return
    }
    if (owner === undefined && relocations.delete(id))
      await transport('resources_abort', { transactionId: id })
  }
  function adapterForPlugin(pluginId: string) {
    const owner = Symbol('resource-owner')
    pluginOwners.set(pluginId, owner)
    const pendingPasteCancels = new Set<() => void>()
    let disposed = false
    const alive = () => {
      if (disposed) failure('aborted')
    }
    const adapter: PluginResourcesBrokerAdapter = {
      async prepareDocument(request, options) {
        alive()
        active(options)
        const before = current()
        if (before.editable === false) failure('readonly')
        let nativeDrop: string | undefined
        try {
          let files: readonly File[] | undefined
          if (request?.pasteId) {
            const paste = pastes.get(request.pasteId)
            if (paste && paste.owner !== owner) failure('invalid-token')
            pastes.delete(request.pasteId)
            if (
              !paste ||
              Date.now() - paste.created > timeout ||
              !sameDocument(paste.document, before)
            ) {
              paste?.cancel?.()
              failure('invalid-token')
            }
            const cancel = () => paste.cancel?.()
            pendingPasteCancels.add(cancel)
            options?.signal?.addEventListener('abort', cancel, { once: true })
            try {
              nativeDrop = paste.nativeDrop
              if (!nativeDrop) files = paste.files ?? (await paste.pending)
            } finally {
              options?.signal?.removeEventListener('abort', cancel)
              pendingPasteCancels.delete(cancel)
            }
            alive()
            check(paste.document, options)
            if (!nativeDrop && !files?.length) return { status: 'cancelled' }
          }
          let destination = request?.destination
          if (
            (files || nativeDrop) &&
            !before.path &&
            !destination &&
            config.chooseDraftDestination
          ) {
            const choice = await config.chooseDraftDestination(options?.signal)
            alive()
            check(before, options)
            if (choice === 'cancelled') return { status: 'cancelled' }
            if (choice !== 'save') destination = choice
          }
          const saved = destination || (await config.ensureDocumentSaved())
          alive()
          if (!saved) return { status: 'cancelled' }
          active(options)
          const document = current()
          if (
            (!destination && !document.path) ||
            !sameDocument(before, document, !!destination || Boolean(before.path))
          )
            failure('stale')
          if (intents.size >= 16) failure('busy')
          const id = `image-intent-${crypto.randomUUID()}`
          intents.set(id, {
            owner,
            document,
            created: Date.now(),
            ...(files ? { files } : {}),
            ...(nativeDrop ? { nativeDrop } : {}),
            ...(destination ? { destination, draftChoice: !request?.destination } : {}),
          })
          nativeDrop = undefined
          return { status: 'ready', id }
        } finally {
          if (nativeDrop) await releaseDrop(nativeDrop)
        }
      },
      async choose(id, options) {
        alive()
        const intent = intents.get(id)
        if (!intent) failure('invalid-token')
        fresh(intent, owner, options)
        intents.delete(id)
        const native: PluginResourcesSource[] = []
        const args = { documentId: intent.document.documentId, detached: !!intent.destination }
        try {
          if (intent.files) {
            for (const file of intent.files) {
              const data = new Uint8Array(await file.arrayBuffer())
              alive()
              check(intent.document, options)
              native.push(
                await transport<PluginResourcesSource>('resources_grant_clipboard', {
                  ...args,
                  name: file.name,
                  data: Array.from(data),
                }),
              )
              alive()
              check(intent.document, options)
            }
          } else {
            const chosen = intent.nativeDrop
              ? await transport<PluginResourcesSource[]>('resources_choose_drop', {
                  ...args,
                  id: intent.nativeDrop,
                })
              : await transport<PluginResourcesSource[]>('resources_choose_image', args)
            if (!Array.isArray(chosen)) failure('invalid-input')
            native.push(...chosen)
          }
          alive()
          check(intent.document, options)
          if (!native.length) return null
          if (native.length > 8) failure('too-large')
          const verified = native.map((item) => {
            const source = copyPluginResourcesSource(item)
            if (!source || source.additionalIds) failure('invalid-input')
            return source
          })
          const bytes = verified.reduce((sum, item) => sum + item.sizeBytes, 0)
          if (bytes > (intent.destination === 'base64' ? maxInlineBytes : maxBatchBytes))
            failure('too-large')
          const first = copyPluginResourcesSource({
            ...verified[0]!,
            ...(verified.length > 1
              ? { additionalIds: verified.slice(1).map((item) => item.id) }
              : {}),
          })
          const upload =
            intent.destination === 'upload'
              ? await config.confirmUpload?.(native.length, options?.signal)
              : undefined
          const folder =
            intent.destination === 'folder'
              ? await transport<string | null>('resources_choose_image_folder', {})
              : undefined
          alive()
          check(intent.document, options)
          if (
            (intent.destination === 'upload' && !upload) ||
            (intent.destination === 'folder' && !folder)
          ) {
            await Promise.all(
              native.map((item) =>
                transport('resources_release_source', { sourceId: item.id }).catch(report),
              ),
            )
            return null
          }
          for (const source of verified) {
            sources.set(source.id, {
              owner,
              document: intent.document,
              created: Date.now(),
              source,
              ...(intent.destination
                ? { destination: intent.destination, draftChoice: !!intent.draftChoice }
                : {}),
              ...(upload ? { upload } : {}),
              ...(folder ? { folder } : {}),
            })
          }
          return first
        } catch (error) {
          for (const source of native)
            if (source?.id)
              await transport('resources_release_source', { sourceId: source.id }).catch(report)
          throw error
        }
      },
      async stage(request, snapshot, options) {
        alive()
        const source = sources.get(request.sourceId)
        if (!source) failure('invalid-token')
        fresh(source, owner, options)
        if (snapshot.id !== request.snapshotId || !sameDocument(source.document, snapshot))
          failure('stale')
        const requested = request.strategy
        const detached = requested === 'base64' || requested === 'upload' || requested === 'folder'
        if (
          (source.draftChoice ? undefined : source.destination) !==
          (detached ? requested : undefined)
        )
          failure('invalid-token')
        const strategy = source.destination ?? requested
        sources.delete(request.sourceId)
        let prepared: NativePrepared | undefined
        try {
          const args = { documentId: source.document.documentId, sourceId: source.source.id }
          let native: NativePrepared['assets'][number]
          if (strategy === 'base64' || strategy === 'upload') {
            native = await transport<NativePrepared['assets'][number]>(
              strategy === 'base64' ? 'resources_embed_image' : 'resources_upload_image',
              { ...args, ...(source.upload ? { config: source.upload } : {}) },
            )
          } else {
            const policy =
              strategy === 'custom'
                ? { custom: request.directory }
                : strategy === 'folder'
                  ? { folder: source.folder }
                  : strategy
            prepared = await transport<NativePrepared>('resources_stage_image', { ...args, policy })
            if (prepared.assets.length !== 1) failure('invalid-input')
            native = prepared.assets[0]!
          }
          alive()
          check(source.document, options)
          if (!validStagedDestination(native.relativePath, strategy)) failure('invalid-input')
          const asset = copyPluginResourcesAsset({
            id: native.id,
            reference: source.destination ? 'milkup-asset:' + native.id : native.relativePath,
            mimeType: native.mimeType,
            width: native.width,
            height: native.height,
            sizeBytes: source.source.sizeBytes,
          })
          assets.set(asset.id, {
            owner,
            document: source.document,
            created: Date.now(),
            asset,
            ...(prepared ? { transactionId: prepared.id } : {}),
            ...(source.destination ? { destination: native.relativePath } : {}),
            snapshotId: snapshot.id,
          })
          return asset
        } catch (error) {
          if (prepared)
            await transport('resources_abort', { transactionId: prepared.id }).catch(report)
          else
            await transport('resources_release_source', { sourceId: source.source.id }).catch(
              report,
            )
          throw error
        }
      },
      async abort(id) {
        await abortOwned(id, owner)
      },
    }
    return Object.freeze({
      adapter,
      dispose(): void {
        if (disposed) return
        disposed = true
        if (pluginOwners.get(pluginId) === owner) pluginOwners.delete(pluginId)
        for (const [id, paste] of pastes)
          if (paste.owner === owner) {
            pastes.delete(id)
            paste.cancel?.()
          }
        for (const cancel of pendingPasteCancels) cancel()
        pendingPasteCancels.clear()
        for (const [id, record] of [...intents, ...sources, ...assets]) {
          if (record.owner === owner) void abortOwned(id, owner).catch(report)
        }
      },
    })
  }
  return Object.freeze({
    adapterForPlugin,
    releaseDrop,
    /** GTK never sends paths to the WebView. Consume the native drop before
     * changing the selection, and bind its replacement token to this instance. */
    async grantNativeDrop(id: string, pluginId: string, place: () => boolean): Promise<string> {
      const before = current()
      const owner = pasteOwner(pluginId)
      check(before)
      admitPaste()
      const nativeDrop = await transport<string>('resources_claim_drop', {
        id,
        documentId: before.documentId,
      })
      try {
        check(before)
        if (pluginOwners.get(pluginId) !== owner) failure('aborted')
        admitPaste()
        if (!place()) failure('stale')
        const document = current()
        if (
          document.editable === false ||
          document.documentId !== before.documentId ||
          document.version !== before.version ||
          document.saveLocationGeneration !== before.saveLocationGeneration ||
          pluginOwners.get(pluginId) !== owner
        )
          failure('stale')
        const pasteId = 'image-paste-' + crypto.randomUUID()
        pastes.set(pasteId, {
          owner,
          document,
          nativeDrop,
          created: Date.now(),
          cancel: () => void releaseDrop(nativeDrop),
        })
        return pasteId
      } catch (error) {
        await releaseDrop(nativeDrop)
        throw error
      }
    },
    grantPaste(files: readonly File[], event: Event, pluginId: string): string {
      if (!nativePaste(event, files)) failure('gesture-required')
      const owner = pasteOwner(pluginId)
      if (files.length > 8 || files.reduce((size, file) => size + file.size, 0) > maxBatchBytes)
        failure('too-large')
      for (const file of files) {
        if (!importMimeTypes.has(file.type)) failure('unsupported')
        if (file.size < 1 || file.size > maxBytes) failure('too-large')
      }
      admitPaste()
      const id = `image-paste-${crypto.randomUUID()}`
      pastes.set(id, { owner, files: [...files], document: current(), created: Date.now() })
      return id
    },
    grantClipboardPaste(
      event: Event,
      options: { readonly signal: AbortSignal; readonly pluginId: string },
    ): string {
      if (!nativePaste(event)) failure('gesture-required')
      const owner = pasteOwner(options.pluginId)
      const document = current()
      check(document, options)
      if (typeof navigator === 'undefined' || !navigator.clipboard?.read) failure('unsupported')
      admitPaste()
      const controller = new AbortController()
      const cancel = () => controller.abort()
      options.signal.addEventListener('abort', cancel, { once: true })
      const pending = readClipboardImagesWithinLease(
        () => navigator.clipboard.read(),
        () => check(document, options),
        controller.signal,
      ).finally(() => options.signal.removeEventListener('abort', cancel))
      // The command consumes this promise later; suppress an unhandled rejection
      // if permission denial wins the race against worker command delivery.
      void pending.catch(() => undefined)
      const id = `image-paste-${crypto.randomUUID()}`
      pastes.set(id, { owner, document, pending, cancel, created: Date.now() })
      return id
    },
    /** The worker edits a small opaque reference. Expand only a staged token in its
     * original Markdown destination, once, and adjust the committed selection. */
    materialize(
      snapshot: PluginEditingSnapshot,
      request: PluginEditingApplyRequest,
    ): PluginEditingApplyRequest {
      const substitutions = new Map<string, string>()
      for (const id of request.assetIds ?? []) {
        const staged = assets.get(id)
        if (
          !staged ||
          staged.snapshotId !== snapshot.id ||
          !sameDocument(staged.document, snapshot)
        )
          failure('invalid-token')
        if (staged.destination) substitutions.set(staged.asset.reference, staged.destination)
      }
      if (!substitutions.size) return request
      const change = request.changes[0]
      if (
        !change ||
        request.changes.length !== 1 ||
        !request.selection ||
        request.selection.anchor !== change.from + change.insert.length ||
        request.selection.head !== request.selection.anchor
      )
        failure('invalid-input')
      const insert = change.insert.replace(
        /\]\((milkup-asset:[A-Za-z0-9_-]{1,128})(?=[ )])/g,
        (_match, key: string) => {
          const value = substitutions.get(key)
          if (!value) failure('invalid-token')
          substitutions.delete(key)
          return '](' + value
        },
      )
      if (substitutions.size) failure('invalid-input')
      if (insert.length > 2 * 1024 * 1024) failure('too-large')
      const cursor = change.from + insert.length
      return {
        ...request,
        changes: [{ ...change, insert }],
        selection: { anchor: cursor, head: cursor },
      }
    },
    async assertAssets(snapshot: PluginEditingSnapshot, ids: readonly string[]): Promise<void> {
      check(snapshot)
      for (const id of ids) {
        const asset = assets.get(id)
        if (!asset || asset.snapshotId !== snapshot.id || !sameDocument(asset.document, snapshot))
          failure('invalid-token')
        if (asset.transactionId)
          await transport('resources_validate_assets', {
            transactionId: asset.transactionId,
            documentId: snapshot.documentId,
            assetIds: [id],
          })
        check(snapshot)
        if (assets.get(id) !== asset) failure('invalid-token')
      }
    },
    /** Pin after the final CAS guard and before asynchronous native mutation.
     * Revocation may request cleanup but cannot remove a committing asset. */
    pinAssets(ids: readonly string[]): void {
      for (const id of ids) if (!assets.has(id) || pinned.has(id)) failure('invalid-token')
      for (const id of ids) pinned.add(id)
    },
    async releasePins(ids: readonly string[]): Promise<void> {
      for (const id of ids) pinned.delete(id)
      const cleanup = await Promise.allSettled(
        ids.filter((id) => deferredAborts.has(id)).map((id) => abortOwned(id)),
      )
      const failed = cleanup.find((result) => result.status === 'rejected')
      if (failed?.status === 'rejected') throw failed.reason
    },
    /** Synchronous adoption immediately after the document CAS. An IPC ACK failure
     * must never permit later plugin disposal to delete an already referenced file. */
    acceptAssets(ids: readonly string[]): void {
      for (const id of ids) {
        const asset = assets.get(id)
        if (!asset) continue
        assets.delete(id)
        pinned.delete(id)
        deferredAborts.delete(id)
        if (!asset.transactionId) continue
        void Promise.resolve()
          .then(() =>
            transport('resources_accept', { transactionId: asset.transactionId, assetIds: [id] }),
          )
          .catch(report)
      }
    },
    abort: (id: string): Promise<void> => abortOwned(id),
    async selectSaveTarget(defaultPath: string): Promise<DesktopResourceSaveTarget | undefined> {
      return (
        (await transport<DesktopResourceSaveTarget | null>('resources_choose_save_target', {
          defaultPath,
        })) ?? undefined
      )
    },
    async restoreRecovery(
      recoveryId: string,
      documentId: string,
      relativeURLs: readonly string[],
    ): Promise<void> {
      await transport('resources_restore_recovery', {
        recoveryId,
        documentId,
        relativeUrls: [...relativeURLs],
      })
    },
    readDocumentChunk(
      documentId: string,
      expectedVersion: number,
      fromByte: number,
    ): Promise<{ text: string; nextByte: number; totalBytes: number }> {
      return transport('resources_read_document_chunk', { documentId, expectedVersion, fromByte })
    },
    async prepareRelocation(
      documentId: string,
      targetId: string,
      relativeURLs: readonly string[],
    ): Promise<DesktopResourceRelocation> {
      const result = await transport<DesktopResourceRelocation>('resources_prepare_relocation', {
        documentId,
        targetId,
        relativeUrls: [...relativeURLs],
      })
      relocations.add(result.id)
      return result
    },
    async commitRelocation(id: string): Promise<void> {
      if (!relocations.has(id)) failure('invalid-token')
      await transport('resources_commit_relocation', { transactionId: id })
      relocations.delete(id)
    },
    async resolveImage(
      documentId: string,
      relativeURL: string,
      options?: { readonly signal?: AbortSignal },
    ) {
      if (options?.signal?.aborted) return undefined
      const remote =
        isRemoteImageReference(relativeURL) && config.allowRemoteImage?.(relativeURL) === true
      if (
        !remote &&
        !isManagedResourceReference(relativeURL) &&
        !(config.allowFileImages && isFileImageReference(relativeURL))
      )
        return undefined
      const result = await transport<{
        data: number[]
        mimeType: string
        width: number
        height: number
      }>(
        remote ? 'resources_fetch_image' : 'resources_resolve_image',
        remote ? { url: relativeURL } : { documentId, relativeUrl: relativeURL },
      )
      if (options?.signal?.aborted || (remote && !config.allowRemoteImage?.(relativeURL)))
        return undefined
      if (
        !allowedMimeTypes.has(result.mimeType) ||
        result.data.length < 1 ||
        result.data.length > maxBytes ||
        !Number.isSafeInteger(result.width) ||
        !Number.isSafeInteger(result.height) ||
        result.width < 1 ||
        result.height < 1 ||
        result.width > 16384 ||
        result.height > 16384 ||
        result.width * result.height > 40_000_000
      )
        failure('invalid-input')
      const bytes = Uint8Array.from(result.data)
      const url = URL.createObjectURL(new Blob([bytes], { type: result.mimeType }))
      let disposed = false
      const dispose = () => {
        if (disposed) return
        disposed = true
        URL.revokeObjectURL(url)
        options?.signal?.removeEventListener('abort', dispose)
      }
      options?.signal?.addEventListener('abort', dispose, { once: true })
      return Object.freeze({
        url,
        mimeType: result.mimeType,
        width: result.width,
        height: result.height,
        clipboardBytes: () =>
          !disposed && (!remote || config.allowRemoteImage?.(relativeURL) === true)
            ? bytes
            : undefined,
        dispose,
      })
    },
    async releaseDocument(documentId: string): Promise<void> {
      for (const [id, paste] of pastes)
        if (paste.document.documentId === documentId) {
          pastes.delete(id)
          paste.cancel?.()
        }
      const cleanup = await Promise.allSettled(
        [...intents, ...sources, ...assets]
          .filter(([, record]) => record.document.documentId === documentId)
          .map(([id]) => abortOwned(id)),
      )
      await transport('resources_release_document', { documentId })
      const failed = cleanup.find((result) => result.status === 'rejected')
      if (failed?.status === 'rejected') throw failed.reason
    },
  })
}

export function isRemoteImageReference(url: string): boolean {
  if (url.length > 4096 || !/^https:\/\//iu.test(url) || /[\\\s<>\x00-\x1f\x7f]/u.test(url))
    return false
  try {
    const parsed = new URL(url)
    return !parsed.username && !parsed.password && !!parsed.host
  } catch {
    return false
  }
}

export function isFileImageReference(url: string): boolean {
  return (
    url.length <= 4096 &&
    /^file:\/\/\/[^/]/u.test(url) &&
    !/[\\?#\x00-\x1f\x7f]|%2f|%5c/iu.test(url) &&
    /\.(?:png|jpe?g|webp|gif|bmp|svg)$/iu.test(url)
  )
}

function inlineImage(url: string) {
  return (
    url.length <= Math.ceil(maxBytes / 3) * 4 + 32 &&
    /^data:image\/(?:png|jpeg|webp|gif|bmp|svg\+xml);base64,[a-z0-9+/]+={0,2}$/iu.test(url)
  )
}

function validStagedDestination(url: string, strategy: string) {
  if (strategy === 'base64') return inlineImage(url)
  if (strategy === 'upload') return isRemoteImageReference(url) && !/[()]/u.test(url)
  if (strategy === 'folder') return isFileImageReference(url) && !/[()]/u.test(url)
  return !url.startsWith('data:') && isManagedResourceReference(url)
}

export function isManagedResourceReference(url: string): boolean {
  if (/^data:/iu.test(url)) return inlineImage(url)
  try {
    if (url.length > 2048 || /[?:#\\]|%2f|%5c/iu.test(url)) return false
    const decoded = decodeURIComponent(url).replace(/^\.\//u, '')
    const parts = decoded.split('/')
    return (
      parts.length <= 13 &&
      /\.(?:png|jpe?g|webp|gif|bmp|svg)$/iu.test(decoded) &&
      parts.every(
        (part) => part.length > 0 && !/[\\:\x00-\x1f\x7f]/u.test(part) && !/[. ]$/u.test(part),
      )
    )
  } catch {
    return false
  }
}
export type DesktopResourceService = ReturnType<typeof createDesktopResourceService>
