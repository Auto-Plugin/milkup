import type { Selection } from '@milkup/core'
import type { SyntaxNode } from '@milkup/markdown'
import type { EditingSelection } from './editing-context'
import { openImagePreview } from './image-preview-dialog'
import { bitmapMime, isBitmapResource, type ResolvedImageResource } from './image-resource'

export type ImageResolver = (
  source: string,
  context: { readonly signal: AbortSignal },
) => Promise<ResolvedImageResource | undefined>

export interface ImagePresentationConfig {
  readonly imageResolver?: ImageResolver
  /** Replaces the default managed-only filter. The resolver must authorize every read. */
  readonly imageSourceAllowed?: (source: string) => boolean
}

export type ImagePasteHandler = (
  files: readonly File[],
  context: {
    readonly selection: EditingSelection
    readonly signal: AbortSignal
    readonly event: ClipboardEvent | DragEvent
  },
) => void | Promise<void>

export type EmptyPasteHandler = (context: {
  readonly selection: EditingSelection
  readonly signal: AbortSignal
  readonly event: ClipboardEvent
}) => boolean

function imageFiles(files: FileList | undefined): File[] {
  return Array.from(files ?? []).filter(
    (file) => file instanceof File && (bitmapMime.test(file.type) || file.type === 'image/svg+xml'),
  )
}

export function managedImageURL(value: string): boolean {
  // Decode once solely to reject encoded separators/traversal. The resolver
  // receives the original URL and independently authorizes the resource.
  try {
    if (/%2f|%5c/i.test(value)) return false
    const path = decodeURIComponent(value).replace(/^\.\//, '')
    return (
      /^(?:assets|[^/\\:?#\u0000-\u001f]+\.assets)\/[^/\\:?#\u0000-\u001f]+\.(?:png|jpe?g|webp|gif|bmp)$/i.test(
        path,
      ) && !path.split('/').some((part) => part === '.' || part === '..')
    )
  } catch {
    return false
  }
}

/** Host-owned paste grants are invalidated with the view's editing lifetime. */
export class ImagePasteSession {
  private readonly pending = new Set<AbortController>()
  private readonly listeners = new AbortController()
  constructor(
    private readonly handler: ImagePasteHandler | undefined,
    private readonly onError: (error: unknown) => void,
    private readonly emptyHandler?: EmptyPasteHandler,
  ) {}
  handle(event: ClipboardEvent, selection: EditingSelection): boolean {
    const data = event.clipboardData
    if (!data) return false
    const files = imageFiles(data.files)
    if (!files.length) {
      if (
        !this.emptyHandler ||
        data.files.length ||
        data.items?.length ||
        data.types?.length ||
        data.getData('text/plain') ||
        data.getData('text/html')
      )
        return false
      this.abort()
      const controller = new AbortController()
      this.pending.add(controller)
      try {
        const claimed = this.emptyHandler({
          selection: Object.freeze({ anchor: selection.anchor, head: selection.head }),
          signal: controller.signal,
          event,
        })
        if (claimed) {
          event.preventDefault()
          return true
        }
      } catch (error) {
        this.onError(error)
      }
      controller.abort()
      this.pending.delete(controller)
      return false
    }
    return this.accept(event, files, selection)
  }
  bindDrop(
    target: HTMLElement,
    editable: () => boolean,
    place: (event: DragEvent) => EditingSelection | undefined,
  ): void {
    if (!this.handler) return
    const options = { signal: this.listeners.signal }
    target.addEventListener(
      'dragover',
      (event) => {
        const transfer = event.dataTransfer
        if (event.defaultPrevented || !transfer?.types.includes('Files')) return
        event.preventDefault()
        transfer.dropEffect = editable() ? 'copy' : 'none'
      },
      options,
    )
    target.addEventListener(
      'drop',
      (event) => {
        if (event.defaultPrevented || !event.dataTransfer) return
        const files = imageFiles(event.dataTransfer.files)
        if (!files.length) return
        event.preventDefault()
        if (!editable()) return
        const selection = place(event)
        if (selection) this.accept(event, files, selection)
      },
      options,
    )
  }
  private accept(
    event: ClipboardEvent | DragEvent,
    files: readonly File[],
    selection: EditingSelection,
  ): boolean {
    if (!this.handler) return false
    event.preventDefault()
    this.abort()
    const controller = new AbortController()
    this.pending.add(controller)
    try {
      const result = this.handler(Object.freeze(files), {
        selection: Object.freeze({ anchor: selection.anchor, head: selection.head }),
        signal: controller.signal,
        event,
      })
      void Promise.resolve(result).catch((error) => {
        if (!controller.signal.aborted) this.onError(error)
      })
      // Keep the signal alive until invalidation even when a handler just queues
      // a host grant and returns synchronously.
    } catch (error) {
      if (!controller.signal.aborted) this.onError(error)
    }
    return true
  }
  abort(): void {
    for (const controller of this.pending) controller.abort()
    this.pending.clear()
  }
  destroy(): void {
    this.listeners.abort()
    this.abort()
  }
}

interface ImageEntry {
  readonly controller: AbortController
  element: HTMLElement
  resource?: ResolvedImageResource
  control?: HTMLElement
  previewing?: boolean
  height?: number
}

interface ImageActions {
  readonly layout: () => void
  readonly canInteract: () => boolean
  readonly select: (from: number, to: number) => void
}

// Hold large data URLs outside DOM attributes. Only parser-owned nodes may
// initiate reads, even if a renderer emits a similarly named class.
interface ImageSource {
  readonly url: string
  readonly alt: string
  readonly title: string
}
const sources = new WeakMap<HTMLElement, ImageSource>()

export function markInlineImage(
  element: HTMLElement,
  node: SyntaxNode,
  selection: Selection,
): void {
  if (node.status !== 'valid' || typeof node.data?.destination !== 'string') return
  sources.set(element, {
    url: node.data.destination,
    alt: typeof node.data.label === 'string' ? imageAltText(node.data.label) : '',
    title: typeof node.data.title === 'string' ? node.data.title : '',
  })
  const destination = node.contentRanges?.[1]
  if (destination && node.data.destination.length > 160) {
    const from = Number(element.dataset.from) + destination.from - node.from
    const field = element.querySelector<HTMLElement>(':scope > [data-from="' + from + '"]')
    if (field) compactDataAddress(field, from, selection)
  }
  showSource(element, true)
}

// Keep the original Markdown in the DOM, but never make the editor a million
// pixels wide when selecting a pasted screenshot. Both ends of a selection
// always have visible source context, including a caret inside the encoding.
export function dataAddressSegments(raw: string, from: number, selection: Selection) {
  const encoded =
    /^[ \t]*<?data:image\/(?:png|jpeg|webp|gif|bmp|svg\+xml);base64,([a-z0-9+/=]{160,})/i.exec(raw)
  if (!encoded) return
  const end = from + encoded[0].length
  const start = end - encoded[1]!.length
  const context = 16
  const visible = [
    { from, to: start + context },
    { from: end - context, to: from + raw.length },
  ]
  for (const range of selection.ranges)
    for (const point of [range.anchor, range.head])
      if (point > start && point < end)
        visible.push({ from: Math.max(start, point - context), to: Math.min(end, point + context) })
  const parts: Array<{ from: number; to: number; hidden: boolean }> = []
  let cursor = from
  for (const part of visible.sort((a, b) => a.from - b.from)) {
    if (part.from > cursor) parts.push({ from: cursor, to: part.from, hidden: true })
    if (part.to > cursor)
      parts.push({ from: Math.max(cursor, part.from), to: part.to, hidden: false })
    cursor = Math.max(cursor, part.to)
  }
  return parts
}

function compactDataAddress(field: HTMLElement, from: number, selection: Selection): void {
  const raw = field.textContent ?? ''
  const parts = dataAddressSegments(raw, from, selection)
  if (!parts) return
  const document = field.ownerDocument
  field.replaceChildren()
  for (const part of parts) {
    const span = document.createElement('span')
    span.dataset.from = String(part.from)
    span.dataset.to = String(part.to)
    span.textContent = raw.slice(part.from - from, part.to - from)
    if (part.hidden) {
      span.className = 'milkup-marker-hidden'
      const indicator = document.createElement('span')
      indicator.className = 'milkup-image-omission'
      indicator.title =
        '已折叠 ' + (part.to - part.from) + ' 个字符，可在源码模式中查看完整图片数据'
      indicator.setAttribute('role', 'img')
      indicator.setAttribute('aria-label', indicator.title)
      indicator.style.cssText =
        'display:inline-block;vertical-align:middle;width:1em;margin-inline:.25em;border-bottom:.18em dotted currentColor'
      field.append(indicator)
    }
    field.append(span)
  }
}

function showSource(element: HTMLElement, show: boolean): void {
  for (const piece of Array.from(element.children))
    if (piece.hasAttribute('data-from')) piece.classList.toggle('milkup-marker-hidden', !show)
}

function imageRange(element: HTMLElement): HTMLElement {
  const label = element.parentElement
  const link = label?.parentElement
  // Delete the wrapper only when the image is the entire link label.
  return link?.classList.contains('milkup-inline-link') &&
    label?.dataset.from === element.dataset.from &&
    label?.dataset.to === element.dataset.to
    ? link
    : element
}

function imageAltText(source: string): string {
  return source.replace(/\\(.)/g, (match, character: string) => {
    const code = character.charCodeAt(0)
    return (code >= 33 && code <= 47) ||
      (code >= 58 && code <= 64) ||
      (code >= 91 && code <= 96) ||
      (code >= 123 && code <= 126)
      ? character
      : match
  })
}

const imageViews = new WeakMap<HTMLElement, ImagePresentation>()

/** Borrow an exact live preview for a host copy action. Ownership and disposal
 * remain with the editor. Never start a new read in response to a copy. */
export function getPreviewImageResource(
  root: HTMLElement,
  from: number,
  to: number,
  url: string,
): ResolvedImageResource | undefined {
  return imageViews.get(root)?.resourceAt(root, from, to, url)
}

/** The original source spans remain authoritative for edits and clipboard text. */
export class ImagePresentation {
  private readonly entries = new Map<HTMLElement, ImageEntry>()
  private readonly watched = new Set<HTMLElement>()
  private readonly visible = new Set<HTMLElement>()
  private readonly observer: MutationObserver | undefined
  private readonly viewport: IntersectionObserver | undefined
  private stopped = false
  private readonly resolver: ImageResolver | undefined
  private readonly allowed: (source: string) => boolean
  constructor(
    private readonly content: HTMLElement,
    config: ImagePresentationConfig,
    private readonly actions: ImageActions,
  ) {
    this.resolver = config.imageResolver
    this.allowed = config.imageSourceAllowed ?? managedImageURL
    if (!this.resolver) return
    imageViews.set(content, this)
    if (content.parentElement) imageViews.set(content.parentElement, this)
    const Observer = content.ownerDocument.defaultView?.IntersectionObserver
    if (Observer) {
      this.viewport = new Observer(
        (changes) => {
          for (const change of changes) {
            const element = change.target as HTMLElement
            if (!this.watched.has(element)) continue
            if (change.isIntersecting) this.visible.add(element)
            else {
              this.visible.delete(element)
              const entry = this.entries.get(element)
              if (entry) entry.height = change.boundingClientRect.height
            }
          }
          this.sync()
        },
        { root: content.parentElement },
      )
    }
    this.observer = new MutationObserver((records) => {
      // Only inspect changed rows. Inserting a thumbnail or scrolling the
      // document must not initiate another whole-document image scan.
      for (const record of records) {
        const target = record.target as HTMLElement
        if (this.watched.has(target) && !target.firstElementChild) this.unwatch(target)
        for (const node of Array.from(record.removedNodes))
          if (!content.contains(node)) this.visit(node, this.unwatch)
        for (const node of Array.from(record.addedNodes))
          if (content.contains(node)) this.visit(node, this.watch)
      }
      this.sync()
    })
    this.observer.observe(content, { childList: true, subtree: true })
    this.visit(content, this.watch)
    this.sync()
  }

  resourceAt(
    root: HTMLElement,
    from: number,
    to: number,
    url: string,
  ): ResolvedImageResource | undefined {
    if (this.stopped || !root.isConnected || !this.actions.canInteract()) return
    for (const [element, entry] of this.entries) {
      if (!entry.resource || entry.controller.signal.aborted || sources.get(element)?.url !== url)
        continue
      const wrapper = imageRange(element)
      if (
        (Number(element.dataset.from) !== from || Number(element.dataset.to) !== to) &&
        (Number(wrapper.dataset.from) !== from || Number(wrapper.dataset.to) !== to)
      )
        continue
      if (
        root.contains(element) &&
        this.content.contains(element) &&
        entry.control &&
        element.contains(entry.control) &&
        entry.control.getAttribute('src') === entry.resource.url &&
        this.permitted(url)
      )
        return entry.resource
    }
  }

  private permitted(url: string): boolean {
    try {
      return this.allowed(url)
    } catch {
      return false
    }
  }

  private visit(node: Node, handle: (element: HTMLElement) => void): void {
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const element = node as HTMLElement
    if (sources.has(element)) handle(element)
    if (element.firstElementChild)
      element.querySelectorAll<HTMLElement>('.milkup-inline-image').forEach(handle)
  }

  private readonly watch = (element: HTMLElement): void => {
    if (!sources.has(element) || !element.firstElementChild || this.watched.has(element)) return
    this.watched.add(element)
    if (this.viewport) this.viewport.observe(element)
    else this.visible.add(element)
  }

  private readonly unwatch = (element: HTMLElement): void => {
    this.visible.delete(element)
    if (this.watched.delete(element)) this.viewport?.unobserve(element)
    const entry = this.entries.get(element)
    if (entry) this.release(entry)
  }

  /** A selection or scroll can replace inline syntax. Retain the pointer
   * target across clicks and keep overlapping viewport reads in flight. */
  retainForRender(rows: readonly HTMLElement[]): void {
    if (!this.entries.size) return
    const existing = new Map(
      Array.from(this.entries.values(), (entry) => [entry.element.dataset.from, entry]),
    )
    for (const row of rows) {
      for (const replacement of Array.from(
        row.querySelectorAll<HTMLElement>('.milkup-inline-image'),
      )) {
        const entry = existing.get(replacement.dataset.from)
        if (!entry) continue
        const element = entry.element
        const before = sources.get(element)
        const after = sources.get(replacement)
        if (
          !before ||
          !after ||
          before.url !== after.url ||
          before.alt !== after.alt ||
          before.title !== after.title ||
          element.dataset.to !== replacement.dataset.to
        )
          continue
        this.entries.delete(element)
        this.entries.set(replacement, entry)
        if (this.visible.delete(element)) this.visible.add(replacement)
        entry.element = replacement
        if (entry.control) this.attach(entry, entry.control)
      }
    }
  }

  private attach(entry: ImageEntry, control: HTMLElement): void {
    entry.control = control
    const selected = entry.element.dataset.syntaxVisible === 'true'
    entry.element.style.display = entry.resource ? 'block' : ''
    entry.element.style.minHeight = ''
    showSource(entry.element, selected || !entry.resource)
    entry.element.prepend(control)
    if (entry.resource) control.style.outline = selected ? '2px solid var(--primary, #4183c4)' : ''
  }

  private sync(): void {
    if (this.stopped || !this.resolver) return
    for (const [element, entry] of this.entries) {
      if (!this.content.contains(element) || !element.firstElementChild) this.release(entry)
      else if (!this.visible.has(element) && !entry.previewing) this.release(entry, entry.height)
    }
    // Count pending reads and the open dialog in the same budget.
    for (const element of this.visible) {
      if (this.entries.size >= 32) break
      if (this.entries.has(element)) continue
      const source = sources.get(element)
      if (!source?.url || !element.firstElementChild || !this.content.contains(element)) continue
      if (!this.permitted(source.url)) continue
      const entry: ImageEntry = { controller: new AbortController(), element }
      this.entries.set(element, entry)
      void this.resolve(entry, source)
    }
  }
  private async resolve(entry: ImageEntry, source: ImageSource): Promise<void> {
    try {
      const resource = await this.resolver!(source.url, { signal: entry.controller.signal })
      if (
        entry.controller.signal.aborted ||
        this.stopped ||
        !this.content.contains(entry.element)
      ) {
        resource?.dispose()
        return
      }
      if (!resource || !isBitmapResource(resource)) {
        resource?.dispose()
        this.failed(entry)
        return
      }
      entry.resource = resource
      const image = entry.element.ownerDocument.createElement('img')
      image.className = 'milkup-image-preview'
      image.alt = source.alt
      image.title = source.title || '双击查看大图'
      image.tabIndex = 0
      image.setAttribute('role', 'button')
      image.setAttribute('aria-haspopup', 'dialog')
      image.setAttribute('aria-label', source.alt || source.title || '查看大图')
      image.draggable = false
      image.decoding = 'async'
      image.style.display = 'block'
      image.style.maxWidth = '100%'
      image.style.maxHeight = '480px'
      image.style.width = 'auto'
      image.style.height = 'auto'
      image.style.objectFit = 'contain'
      image.style.cursor = 'zoom-in'
      image.style.marginInline = 'auto'
      image.style.borderRadius = '4px'
      image.style.outlineOffset = '2px'
      image.width = resource.width
      image.height = resource.height
      image.addEventListener('load', () => {
        if (!entry.controller.signal.aborted) this.actions.layout()
      })
      image.addEventListener('error', () => this.failed(entry), { once: true })
      const active = () =>
        !entry.controller.signal.aborted &&
        this.content.contains(image) &&
        this.actions.canInteract()
      const preview = () => {
        if (!active() || entry.previewing) return
        entry.previewing = openImagePreview({
          document: image.ownerDocument,
          resource,
          alt: image.alt,
          title: source.title,
          signal: entry.controller.signal,
          onClose: () => {
            entry.previewing = false
            if (!entry.controller.signal.aborted) this.sync()
          },
        })
      }
      image.addEventListener('pointerdown', stopSelectionDrag)
      image.addEventListener('mousedown', stopSelectionDrag)
      image.addEventListener('click', (event) => {
        event.preventDefault()
        event.stopPropagation()
        if (!active() || event.detail > 1) return
        const range = imageRange(entry.element)
        this.actions.select(Number(range.dataset.from), Number(range.dataset.to))
      })
      image.addEventListener('dblclick', (event) => {
        event.preventDefault()
        event.stopPropagation()
        preview()
      })
      image.addEventListener('keydown', (event) => {
        event.stopPropagation()
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          if (!event.repeat) preview()
        }
      })
      image.src = resource.url
      this.attach(entry, image)
      this.actions.layout()
    } catch {
      this.failed(entry)
    }
  }
  private failed(entry: ImageEntry): void {
    if (entry.controller.signal.aborted || !this.content.contains(entry.element)) return
    entry.controller.abort()
    entry.control?.remove()
    entry.resource?.dispose()
    delete entry.resource
    // An input has no text node, so its label cannot alter source offsets.
    const retry = entry.element.ownerDocument.createElement('input')
    retry.type = 'button'
    retry.className = 'milkup-image-retry'
    retry.value = '图片加载失败，点击重试'
    retry.style.cursor = 'pointer'
    retry.style.marginInlineEnd = '0.5em'
    retry.addEventListener('keydown', (event) => event.stopPropagation())
    retry.addEventListener('click', (event) => {
      event.stopPropagation()
      if (this.entries.get(entry.element) !== entry || !this.actions.canInteract()) return
      this.release(entry)
      this.sync()
      this.actions.layout()
    })
    this.attach(entry, retry)
    this.actions.layout()
  }
  private release(entry: ImageEntry, height = 0): void {
    this.entries.delete(entry.element)
    entry.controller.abort()
    entry.control?.remove()
    entry.resource?.dispose()
    // Retain the measured box above the viewport. Shrinking it to one line
    // would shift the scroll anchor and immediately reload the same image.
    entry.element.style.display = height > 0 ? 'block' : ''
    entry.element.style.minHeight = height > 0 ? String(height) + 'px' : ''
    showSource(entry.element, true)
  }
  private clear(): void {
    for (const entry of this.entries.values()) this.release(entry)
    for (const element of this.watched) {
      element.style.minHeight = ''
      element.style.display = ''
    }
  }
  private disconnect(): void {
    this.viewport?.disconnect()
    this.watched.clear()
    this.visible.clear()
  }
  /** An asynchronous source replacement can leave the old DOM in place.
   * Invalidate those nodes before the resolver starts serving the next file. */
  retireDocument(): void {
    if (!this.resolver) return
    this.content
      .querySelectorAll<HTMLElement>('.milkup-inline-image')
      .forEach((element) => sources.delete(element))
    this.clear()
    this.disconnect()
  }
  refresh(): void {
    if (this.stopped) return
    this.clear()
    this.sync()
    this.actions.layout()
  }
  destroy(): void {
    this.stopped = true
    imageViews.delete(this.content)
    if (this.content.parentElement) imageViews.delete(this.content.parentElement)
    this.observer?.disconnect()
    this.clear()
    this.disconnect()
  }
}

function stopSelectionDrag(event: MouseEvent): void {
  if (event.button !== 0) return
  event.stopPropagation()
  event.preventDefault()
}
