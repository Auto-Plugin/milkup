import { isBitmapResource, type ResolvedImageResource } from './image-resource'

export interface ImagePreviewOptions {
  readonly document: Document
  readonly resource: ResolvedImageResource
  readonly signal: AbortSignal
  readonly onClose: () => void
  readonly title?: string
  readonly alt?: string
  readonly fileName?: string
  readonly previous?: () => void
  readonly next?: () => void
}

/** The caller owns the lease. A successful open calls onClose exactly once,
 * before any navigation callback. A rejected open leaves the lease untouched. */
export function openImagePreview(options: ImagePreviewOptions): boolean {
  const { document, resource, title, alt, fileName, signal, onClose, previous, next } = options
  const win = document.defaultView
  if (
    !win ||
    !document.body ||
    signal.aborted ||
    !isBitmapResource(resource) ||
    document.querySelector('.milkup-image-dialog[open]')
  )
    return false
  const dialog = document.createElement('dialog')
  dialog.className = 'milkup-image-dialog'
  dialog.setAttribute('aria-label', '图片预览')
  dialog.style.cssText =
    'position:fixed;inset:0;margin:0;padding:0;border:0;width:100vw;height:100vh;max-width:none;max-height:none;background:rgb(16 16 18 / 96%);color:white;overflow:hidden;user-select:none'
  const layout = document.createElement('div')
  layout.style.cssText = 'height:100%;display:grid;grid-template-rows:auto minmax(0,1fr)'
  const toolbar = document.createElement('div')
  toolbar.style.cssText =
    'display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:10px;background:rgb(0 0 0 / 25%);font:14px system-ui'
  const caption = document.createElement('span')
  caption.style.cssText = 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap'
  caption.textContent = fileName || title || alt || '图片预览'
  caption.title = caption.textContent
  toolbar.append(caption)
  const viewport = document.createElement('div')
  viewport.className = 'milkup-image-viewport'
  viewport.style.cssText =
    'display:flex;overflow:auto;overscroll-behavior:contain;touch-action:none;min-width:0'
  const image = document.createElement('img')
  image.alt = alt || fileName || ''
  image.draggable = false
  image.style.cssText = 'margin:auto;flex:none;max-width:none;max-height:none;pointer-events:none'
  image.src = resource.url
  viewport.append(image)
  layout.append(toolbar, viewport)
  dialog.append(layout)

  function button(label: string, text: string, action: () => void): HTMLButtonElement {
    const control = document.createElement('button')
    control.type = 'button'
    control.title = label
    control.setAttribute('aria-label', label)
    control.textContent = text
    control.style.cssText =
      'border:1px solid #ffffff30;border-radius:6px;min-width:32px;height:32px;padding:0 9px;background:#ffffff14;color:inherit;cursor:pointer;font:inherit'
    control.addEventListener('click', action)
    toolbar.append(control)
    return control
  }

  let scale = 1
  let fitting = true
  const fit = () =>
    Math.min(
      1,
      (viewport.clientWidth || resource.width) / resource.width,
      (viewport.clientHeight || resource.height) / resource.height,
    )
  function resize(
    next?: number,
    x = viewport.clientWidth / 2,
    y = viewport.clientHeight / 2,
  ): void {
    // Keep the pixel underneath the pointer in place as scroll extents grow.
    const rect = image.getBoundingClientRect()
    const bounds = viewport.getBoundingClientRect()
    const u = rect.width ? (bounds.left + x - rect.left) / rect.width : 0.5
    const v = rect.height ? (bounds.top + y - rect.top) / rect.height : 0.5
    fitting = next === undefined
    scale = next === undefined ? fit() : Math.max(fit() / 5, Math.min(next, 8))
    image.style.width = String(resource.width * scale) + 'px'
    image.style.height = String(resource.height * scale) + 'px'
    viewport.scrollLeft = u * resource.width * scale - x
    viewport.scrollTop = v * resource.height * scale - y
    viewport.style.cursor = scale > fit() ? 'grab' : 'default'
    percentage.textContent = String(Math.round(scale * 100)) + '%'
  }
  const fitWindow = () => resize()
  const onResize = () => resize(fitting ? undefined : scale)
  let closed = false
  function close(): void {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', close)
    win?.removeEventListener('resize', onResize)
    if (dialog.open) dialog.close()
    dialog.remove()
    onClose()
  }

  let writing = false
  async function copy(): Promise<void> {
    if (writing || !dialog.open || signal.aborted) return
    writing = true
    copyButton.textContent = '正在复制…'
    try {
      const Item = win?.ClipboardItem
      const clipboard = win?.navigator.clipboard
      if (!Item || !clipboard?.write) throw new Error('Image clipboard unavailable')
      if (!image.complete || !image.naturalWidth) throw new Error('Image is not ready')
      const canvas = document.createElement('canvas')
      canvas.width = resource.width
      canvas.height = resource.height
      const context = canvas.getContext('2d')
      if (!context) throw new Error('Canvas unavailable')
      context.drawImage(image, 0, 0, canvas.width, canvas.height)
      // Start the platform write during the user gesture. Only encode bitmap
      // pixels, without copying metadata, URLs or any surrounding Markdown.
      const png = new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((blob) => {
          if (blob && dialog.open && !signal.aborted) resolve(blob)
          else reject(new Error('Image copy cancelled'))
        }, 'image/png')
      })
      // The platform can reject the write before PNG encoding finishes.
      // Observe both results even when the user closes the dialog meanwhile.
      const write = async () => clipboard.write([new Item({ 'image/png': png })])
      await Promise.all([png, write()])
      copyButton.textContent = '已复制'
    } catch {
      copyButton.textContent = '复制失败，请重试'
    } finally {
      writing = false
    }
  }

  function navigate(action: () => void): void {
    if (closed || signal.aborted) return
    close()
    action()
  }
  if (previous) button('上一张', '‹', () => navigate(previous))
  if (next) button('下一张', '›', () => navigate(next))
  button('缩小', '−', () => resize(scale / 1.25))
  const percentage = document.createElement('span')
  percentage.style.cssText = 'min-width:48px;text-align:center;font-variant-numeric:tabular-nums'
  toolbar.append(percentage)
  button('放大', '+', () => resize(scale * 1.25))
  button('适应窗口', '适应窗口', fitWindow)
  button('原始尺寸', '1:1', () => resize(1))
  const copyButton = button('复制图片', '复制图片', () => void copy())
  copyButton.setAttribute('aria-live', 'polite')
  button('关闭图片预览', '×', close).autofocus = true

  dialog.addEventListener('keydown', (event) => {
    event.stopPropagation()
    if (event.key === 'Escape') close()
    else if (event.key === 'ArrowLeft' && previous) navigate(previous)
    else if (event.key === 'ArrowRight' && next) navigate(next)
    else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c') void copy()
    else if (event.key === '0') fitWindow()
    else if (event.key === '1') resize(1)
    else if (event.key === '+' || event.key === '=') resize(scale * 1.25)
    else if (event.key === '-') resize(scale / 1.25)
    else return
    event.preventDefault()
  })
  viewport.addEventListener(
    'wheel',
    (event) => {
      event.preventDefault()
      if (!event.deltaY) return
      const rect = viewport.getBoundingClientRect()
      resize(
        scale * (event.deltaY < 0 ? 1.2 : 1 / 1.2),
        event.clientX - rect.left,
        event.clientY - rect.top,
      )
    },
    { passive: false },
  )
  viewport.addEventListener('dblclick', fitWindow)
  let drag: { id: number; x: number; y: number } | undefined
  viewport.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || scale <= fit() || drag) return
    viewport.setPointerCapture(event.pointerId)
    drag = {
      id: event.pointerId,
      x: event.clientX + viewport.scrollLeft,
      y: event.clientY + viewport.scrollTop,
    }
    viewport.style.cursor = 'grabbing'
  })
  viewport.addEventListener('pointermove', (event) => {
    if (drag?.id !== event.pointerId) return
    viewport.scrollLeft = drag.x - event.clientX
    viewport.scrollTop = drag.y - event.clientY
  })
  viewport.addEventListener('lostpointercapture', () => {
    drag = undefined
    viewport.style.cursor = scale > fit() ? 'grab' : 'default'
  })
  document.body.append(dialog)
  try {
    dialog.showModal()
  } catch {
    dialog.remove()
    return false
  }
  dialog.addEventListener('close', close, { once: true })
  if (signal.aborted) {
    close()
    return true
  }
  signal.addEventListener('abort', close, { once: true })
  win.addEventListener('resize', onResize)
  fitWindow()
  return true
}
