import { EditorState, MemoryDocumentSource, MemoryTextDocument, Selection } from '@milkup/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dataAddressSegments } from '../image-presentation'
import {
  EditorView,
  SourceDocumentView,
  getPreviewImageResource,
  openImagePreview,
  type ImagePasteHandler,
  type ImagePresentationConfig,
} from '../index'

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const cleanup: Array<() => void> = []
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function bitmap(type = 'image/png') {
  return { url: 'blob:host-preview', mimeType: type, width: 800, height: 600, dispose: vi.fn() }
}

async function mount(
  windowed: boolean,
  text: string,
  options: ImagePresentationConfig & { onImagePaste?: ImagePasteHandler },
) {
  const parent = document.createElement('main')
  document.body.append(parent)
  const onEdit = vi.fn()
  const config = { parent, mode: 'live' as const, editable: true, ...options }
  const view = windowed
    ? new SourceDocumentView({
        ...config,
        source: new MemoryDocumentSource({ documentId: 'image-preview', text }),
        onEdit,
      })
    : new EditorView({
        ...config,
        state: new EditorState({ doc: new MemoryTextDocument(text) }),
      })
  cleanup.push(() => {
    view.destroy()
    parent.remove()
  })
  if (view instanceof SourceDocumentView) await view.renderVisibleWindow()
  await settle()
  const key = async (key: string) => {
    view.inputDOM.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
    )
    if (view instanceof SourceDocumentView) await view.flushPendingEdits()
    await settle()
  }
  return {
    view,
    key,
    onEdit,
    selection: () => (view instanceof EditorView ? view.state.selection : view.selection).main,
    thumbnail: () => view.contentDOM.querySelector<HTMLImageElement>('img.milkup-image-preview')!,
  }
}

// jsdom does not implement the native modal dialog methods.
function stubDialogs() {
  for (const [name, open] of [
    ['showModal', true],
    ['close', false],
  ] as const) {
    const prototype = HTMLDialogElement.prototype
    const original = Object.getOwnPropertyDescriptor(prototype, name)
    Object.defineProperty(prototype, name, {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = open
      },
    })
    cleanup.push(() => {
      if (original) Object.defineProperty(prototype, name, original)
      else Reflect.deleteProperty(prototype, name)
    })
  }
}

function stubImageViewport() {
  const observed = new Set<Element>()
  let callback!: (entries: IntersectionObserverEntry[]) => void
  let root: Element | Document | null | undefined
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(
        notify: (entries: IntersectionObserverEntry[]) => void,
        options: IntersectionObserverInit,
      ) {
        callback = notify
        root = options.root
      }
      observe(element: Element) {
        observed.add(element)
      }
      unobserve(element: Element) {
        observed.delete(element)
      }
      disconnect() {
        observed.clear()
      }
    },
  )
  return {
    observed,
    root: () => root,
    update(entering: Element[], leaving: Element[] = []) {
      const report = (target: Element, isIntersecting: boolean) =>
        ({
          target,
          isIntersecting,
          boundingClientRect: { height: 318 },
        }) as IntersectionObserverEntry
      callback([
        ...entering.map((element) => report(element, true)),
        ...leaving.map((element) => report(element, false)),
      ])
    },
  }
}

it.each(['png', 'svg+xml'])(
  'clips %s address spans to the original field at both selection endpoints',
  (format) => {
    const from = 123
    const raw = 'data:image/' + format + ';base64,' + 'ABcd+/01'.repeat(40)
    for (const selection of [
      Selection.cursor(from + raw.length - 1),
      Selection.range(from + raw.length - 2, from + raw.indexOf(',') + 2),
    ]) {
      const parts = dataAddressSegments(raw, from, selection)!
      let cursor = from
      for (const part of parts) {
        expect(part.from).toBe(cursor)
        expect(part.to).toBeGreaterThan(part.from)
        cursor = part.to
      }
      expect(cursor).toBe(from + raw.length)
    }
  },
)

it('passes workspace navigation to the host after closing exactly one named preview', () => {
  stubDialogs()
  const controller = new AbortController()
  const actions: string[] = []
  const options = {
    document,
    resource: bitmap(),
    fileName: '旅行 <A>.png',
    signal: controller.signal,
    onClose: () => actions.push('close'),
    previous: () => actions.push('previous'),
    next: () => actions.push('next'),
  }
  expect(openImagePreview(options)).toBe(true)
  expect(openImagePreview(options)).toBe(false)
  const dialog = document.querySelector('dialog')!
  expect(dialog.textContent).toContain(options.fileName)
  expect(dialog.querySelector('a')).toBeNull()
  dialog.querySelector<HTMLButtonElement>('[aria-label="上一张"]')!.click()
  expect(actions).toEqual(['close', 'previous'])
  expect(openImagePreview(options)).toBe(true)
  document
    .querySelector('dialog')!
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
  expect(actions).toEqual(['close', 'previous', 'close', 'next'])
  expect(openImagePreview(options)).toBe(true)
  controller.abort()
  expect(document.querySelector('dialog')).toBeNull()
  expect(actions).toEqual(['close', 'previous', 'close', 'next', 'close'])
  expect(openImagePreview(options)).toBe(false)
  expect(options.resource.dispose).not.toHaveBeenCalled()
})

it('rejects raw SVG, direct paths and over-budget bitmaps in the standalone viewer', () => {
  stubDialogs()
  const onClose = vi.fn()
  for (const resource of [
    bitmap('image/svg+xml'),
    { ...bitmap(), url: 'file:///pictures/a.png' },
    { ...bitmap(), url: 'https://example.org/a.png' },
    { ...bitmap(), width: 12_000, height: 10_000 },
  ]) {
    expect(
      openImagePreview({ document, resource, signal: new AbortController().signal, onClose }),
    ).toBe(false)
    expect(document.querySelector('dialog')).toBeNull()
  }
  expect(onClose).not.toHaveBeenCalled()
})

it('leaves no modal or lease behind when the host cannot present the dialog', () => {
  stubDialogs()
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value() {
      throw new Error('Document inactive')
    },
  })
  const resource = bitmap()
  const onClose = vi.fn()
  expect(
    openImagePreview({ document, resource, signal: new AbortController().signal, onClose }),
  ).toBe(false)
  expect(document.querySelector('dialog')).toBeNull()
  expect(onClose).not.toHaveBeenCalled()
  expect(resource.dispose).not.toHaveBeenCalled()
})

it('loads beyond 32, keeps the open dialog alive, and releases offscreen leases without a full DOM scan', async () => {
  stubDialogs()
  const viewport = stubImageViewport()
  let live = 0
  let peak = 0
  const resolve = vi.fn(async (source: string) => {
    peak = Math.max(peak, ++live)
    return {
      ...bitmap(),
      url: 'blob:' + source,
      dispose: () => {
        live--
      },
    }
  })
  const lines = Array.from({ length: 80 }, (_, index) => '![](assets/' + (index + 1) + '.png)')
  const { view } = await mount(false, lines.join('\n'), { imageResolver: resolve })
  const rows = Array.from(view.contentDOM.querySelectorAll<HTMLElement>('.milkup-inline-image'))
  expect(viewport.root()).toBe(view.dom)
  expect(viewport.observed.size).toBe(80)
  expect(resolve).not.toHaveBeenCalled()
  const queries = vi.spyOn(view.contentDOM, 'querySelectorAll')
  viewport.update(rows.slice(32, 65))
  await settle()
  expect(live).toBe(32)
  expect(rows[0]!.querySelector('img')).toBeNull()
  const active = rows[32]!.querySelector('img')!
  expect(active.src).toBe('blob:assets/33.png')
  active.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
  viewport.update([], [rows[32]!])
  await settle()
  expect(document.querySelector('dialog img')?.getAttribute('src')).toBe('blob:assets/33.png')
  expect(rows[64]!.querySelector('img')).toBeNull()
  document.querySelector<HTMLButtonElement>('dialog [aria-label="关闭图片预览"]')!.click()
  await settle()
  expect(rows[32]!.style.minHeight).toBe('318px')
  expect(rows[32]!.querySelector('img')).toBeNull()
  expect(rows[64]!.querySelector('img')?.src).toBe('blob:assets/65.png')
  viewport.update([rows[0]!, rows[32]!], rows.slice(33, 65))
  await settle()
  expect(rows[0]!.querySelector('img')?.src).toBe('blob:assets/1.png')
  expect(rows[32]!.querySelector('img')?.src).toBe('blob:assets/33.png')
  expect(rows[32]!.style.minHeight).toBe('')
  expect(peak).toBe(32)
  expect(live).toBe(2)
  expect(queries.mock.calls.map(([selector]) => selector)).not.toContain('.milkup-inline-image')
  view.destroy()
  expect(viewport.observed.size).toBe(0)
  expect(live).toBe(0)
})

it('retries a visible failure and disposes a late response after the next viewport change', async () => {
  const viewport = stubImageViewport()
  let complete!: (resource: ReturnType<typeof bitmap>) => void
  const late = bitmap()
  const resolve = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockImplementationOnce(
      () =>
        new Promise((done) => {
          complete = done
        }),
    )
    .mockResolvedValueOnce(bitmap())
  const { view, thumbnail } = await mount(false, '![图](assets/a.png)', { imageResolver: resolve })
  const row = view.contentDOM.querySelector('.milkup-inline-image')!
  viewport.update([row])
  await settle()
  row.querySelector<HTMLInputElement>('.milkup-image-retry')!.click()
  expect(resolve).toHaveBeenCalledTimes(2)
  viewport.update([], [row])
  expect(resolve.mock.calls[1]![1].signal.aborted).toBe(true)
  viewport.update([row])
  complete(late)
  await settle()
  expect(late.dispose).toHaveBeenCalledOnce()
  expect(thumbnail()).toBeTruthy()
  expect(resolve).toHaveBeenCalledTimes(3)
})

for (const windowed of [false, true]) {
  describe(windowed ? 'windowed Markdown images' : 'Markdown images', () => {
    it('moves visibility tracking to the current source span without racing an old scroll notification', async () => {
      const viewport = stubImageViewport()
      const resource = bitmap()
      const resolver = vi.fn(async () => resource)
      const { view, thumbnail } = await mount(windowed, '前\n![图](assets/a.png)', {
        imageResolver: resolver,
      })
      const row = () => view.contentDOM.querySelector('.milkup-inline-image')!
      const initial = row()
      viewport.update([initial])
      await settle()
      const image = thumbnail()
      image.click()
      await settle()
      const replacement = row()
      expect(replacement).not.toBe(initial)
      expect(viewport.observed).toEqual(new Set([replacement]))
      viewport.update([replacement], [initial])
      expect(thumbnail()).toBe(image)
      expect(resolver).toHaveBeenCalledOnce()
      viewport.update([], [replacement])
      expect(thumbnail()).toBeNull()
      expect(resource.dispose).toHaveBeenCalledOnce()
    })

    it('lends only a current preview with matching absolute offsets, source and editor for host copy', async () => {
      const prefix = '前😀\n'
      const syntax = '![图](assets/a.png)'
      const linked = '[' + syntax + '](https://example.org)'
      const resource = { ...bitmap(), clipboardBytes: () => new Uint8Array([1, 2]) }
      const resolver = vi.fn(async () => resource)
      const { view, thumbnail } = await mount(windowed, prefix + linked, {
        imageResolver: resolver,
      })
      const from = prefix.length + 1,
        to = from + syntax.length
      const url = 'assets/a.png'
      expect(getPreviewImageResource(view.dom, from, to, url)?.clipboardBytes?.()).toEqual(
        new Uint8Array([1, 2]),
      )
      expect(
        getPreviewImageResource(view.contentDOM, prefix.length, prefix.length + linked.length, url),
      ).toBe(resource)
      expect(getPreviewImageResource(view.dom, from, to - 1, url)).toBeUndefined()
      expect(getPreviewImageResource(view.dom, from, to, 'assets/b.png')).toBeUndefined()
      expect(getPreviewImageResource(document.body, from, to, url)).toBeUndefined()
      thumbnail().remove()
      expect(getPreviewImageResource(view.dom, from, to, url)).toBeUndefined()
      view.destroy()
      expect(getPreviewImageResource(view.dom, from, to, url)).toBeUndefined()
      expect(resolver).toHaveBeenCalledOnce()
    })

    it('selects the complete linked image, preserves source and reuses the same thumbnail on arrow movement', async () => {
      const prefix = '首行😀\n段落 '
      const image = '[![小图](./assets/a.png "标题")](https://example.org/ "链接")'
      const text = prefix + image + ' 后文'
      const resolver = vi.fn(async () => bitmap())
      const { view, thumbnail, selection, key, onEdit } = await mount(windowed, text, {
        imageResolver: resolver,
      })
      const thumb = thumbnail()
      expect(thumb.alt).toBe('小图')
      expect(thumb.title).toBe('标题')
      expect(resolver).toHaveBeenCalledWith('./assets/a.png', expect.anything())
      expect(thumb.parentElement!.querySelectorAll('.milkup-marker-hidden').length).toBeGreaterThan(
        0,
      )
      for (const type of ['pointerdown', 'mousedown', 'click'])
        thumb.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail: 1 }))
      await settle()
      expect(document.activeElement).toBe(view.inputDOM)
      expect(selection()).toMatchObject({ from: prefix.length, to: prefix.length + image.length })
      expect(thumb.parentElement?.querySelector('.milkup-marker-hidden')).toBeNull()
      expect(thumb.closest('.milkup-inline-link')?.textContent).toBe(image)
      expect(thumbnail()).toBe(thumb)
      await key('ArrowLeft')
      expect(selection().head).toBe(prefix.length)
      thumb.click()
      await key('ArrowRight')
      expect(selection().head).toBe(prefix.length + image.length)
      expect(resolver).toHaveBeenCalledTimes(1)
      expect(onEdit).not.toHaveBeenCalled()
      thumb.click()
      await key('Delete')
      if (view instanceof EditorView) {
        expect(view.state.doc.text).toBe(prefix + ' 后文')
        expect(view.state.undo().doc.text).toBe(text)
      } else {
        expect(onEdit).toHaveBeenCalledWith(
          expect.objectContaining({
            from: prefix.length,
            to: prefix.length + image.length,
            insert: '',
            deletedText: image,
          }),
        )
      }
    })

    it('leaves surrounding link text intact when removing just the selected image', async () => {
      const image = '![A](assets/a.png)'
      const prefix = '前\n[文字 '
      const suffix = ' 结束](https://example.org)'
      const { view, thumbnail, onEdit, key, selection } = await mount(
        windowed,
        prefix + image + suffix,
        {
          imageResolver: async () => bitmap(),
        },
      )
      thumbnail().click()
      expect(selection()).toMatchObject({ from: prefix.length, to: prefix.length + image.length })
      await key('Backspace')
      if (view instanceof EditorView) expect(view.state.doc.text).toBe(prefix + suffix)
      else expect(onEdit.mock.calls[0]?.[0].deletedText).toBe(image)
    })

    it('consults host policy even for managed paths and never uses source URLs directly', async () => {
      const urls = [
        'assets/one.gif',
        'a.png',
        '子目录/b.bmp',
        'https://example.org/c.webp',
        'data:image/png;base64,AAAA',
      ]
      let enabled = false
      const resolver = vi.fn(async (source: string) =>
        bitmap(
          source.endsWith('gif') ? 'image/gif' : source.endsWith('bmp') ? 'image/bmp' : 'image/png',
        ),
      )
      const { view } = await mount(windowed, urls.map((url) => '![](' + url + ')').join('\n'), {
        imageSourceAllowed: () => enabled,
        imageResolver: resolver,
      })
      expect(resolver).not.toHaveBeenCalled()
      enabled = true
      view.refreshResourceImages()
      await settle()
      expect(resolver.mock.calls.map(([source]) => source)).toEqual(urls)
      const images = Array.from(view.contentDOM.querySelectorAll('img'))
      expect(images.map((node) => node.src)).toEqual(urls.map(() => 'blob:host-preview'))
      enabled = false
      view.refreshResourceImages()
      expect(view.contentDOM.querySelector('img')).toBeNull()
      expect(view.contentDOM.querySelector('.milkup-image-retry')).toBeNull()
      expect(resolver).toHaveBeenCalledTimes(urls.length)
    })

    it.each(['png', 'svg+xml'])(
      'keeps a 192 KiB %s Base64 address intact without a giant live selection or hidden caret',
      async (format) => {
        const prefix = '前😀\r\n'
        const payload = 'ABcd+/01'.repeat(24_576)
        const url = 'data:image/' + format + ';base64,' + payload
        const markdown = '![截图](' + url + ' "标题")'
        const text = prefix + markdown + '\r\n后文'
        const resolve = vi.fn(async (_source: string) => bitmap())
        const { view, thumbnail, selection, key } = await mount(windowed, text, {
          imageResolver: resolve,
          imageSourceAllowed: (source) => source === url,
        })
        expect(resolve.mock.calls[0]?.[0]).toBe(url)
        expect(thumbnail().title).toBe('标题')
        thumbnail().click()
        const selectionWidth = () =>
          parseFloat(
            view.selectionLayerDOM.querySelector<HTMLElement>('.milkup-selection')!.style.width,
          )
        expect(selectionWidth()).toBeLessThan(1500)
        await settle()
        expect(selection()).toMatchObject({
          from: prefix.length,
          to: prefix.length + markdown.length,
        })
        const row = () => view.contentDOM.querySelector<HTMLElement>('[data-line="2"]')!
        expect(row().textContent).toBe(markdown)
        expect(row().querySelector('.milkup-image-omission')).not.toBeNull()
        expect(selectionWidth()).toBeLessThan(1500)
        const point = text.indexOf(payload) + payload.length / 2
        if (view instanceof SourceDocumentView) view.setSelection(Selection.cursor(point))
        else view.updateState(view.state.applyTransaction({ selection: Selection.cursor(point) }))
        await settle()
        await key('ArrowRight')
        expect(selection().head).toBe(point + 1)
        const context = Array.from(
          row().querySelectorAll<HTMLElement>('[data-from][data-to]'),
        ).find(
          (span) =>
            Number(span.dataset.from) < point &&
            Number(span.dataset.to) > point + 1 &&
            (span.textContent?.length ?? 0) < 100 &&
            !span.closest('.milkup-marker-hidden'),
        )
        expect(context?.textContent).toBe(text.slice(point + 1 - 16, point + 1 + 16))
        expect(row().textContent).toBe(markdown)
        expect(resolve).toHaveBeenCalledTimes(1)
        view.setMode('source')
        await settle()
        expect(row().textContent).toBe(markdown)
        expect(row().querySelector('.milkup-image-omission')).toBeNull()
      },
    )

    it('shows editable source on lookup or decode failure and retries only on demand', async () => {
      const invalid = { ...bitmap(), url: 'https://example.org/untrusted.png' }
      const accepted = bitmap()
      const resolver = vi
        .fn()
        .mockResolvedValueOnce(invalid)
        .mockResolvedValueOnce(accepted)
        .mockRejectedValue(new Error('private host detail'))
      const text = '![图](assets/a.png)'
      const { view, thumbnail, onEdit } = await mount(windowed, text, { imageResolver: resolver })
      const retry = () => view.contentDOM.querySelector<HTMLInputElement>('.milkup-image-retry')!
      expect(thumbnail()).toBeNull()
      expect(invalid.dispose).toHaveBeenCalledTimes(1)
      expect(retry().value).toContain('图片加载失败')
      retry().click()
      await settle()
      thumbnail().dispatchEvent(new Event('error'))
      expect(accepted.dispose).toHaveBeenCalledTimes(1)
      expect(resolver).toHaveBeenCalledTimes(2)
      retry().click()
      await settle()
      expect(view.contentDOM.textContent).toBe(text)
      expect(retry().value).not.toContain('private host detail')
      expect(onEdit).not.toHaveBeenCalled()
    })

    it('opens an isolated modal with zoom, reset, keyboard and source-mode cleanup', async () => {
      stubDialogs()
      const text = '前\n![图](assets/a.png)'
      const resource = bitmap()
      const { view, thumbnail, onEdit } = await mount(windowed, text, {
        imageResolver: async () => resource,
      })
      const thumb = thumbnail()
      thumb.click()
      await settle()
      thumb.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      const dialog = document.querySelector<HTMLDialogElement>('.milkup-image-dialog[open]')!
      const full = dialog.querySelector('img')!
      expect(full.src).toBe('blob:host-preview')
      expect(full.alt).toBe('图')
      dialog.querySelector<HTMLButtonElement>('[aria-label="放大"]')!.click()
      expect(full.style.width).toBe('1000px')
      const viewport = dialog.querySelector<HTMLElement>('.milkup-image-viewport')!
      viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }))
      expect(full.style.width).toBe('1200px')
      const initialScroll = viewport.scrollLeft
      const capture = vi.fn()
      Object.defineProperty(viewport, 'setPointerCapture', { value: capture })
      for (const [type, x] of [
        ['pointerdown', 200],
        ['pointermove', 150],
      ] as const) {
        const event = new MouseEvent(type, { clientX: x })
        Object.defineProperty(event, 'pointerId', { value: 4 })
        viewport.dispatchEvent(event)
      }
      expect(capture).toHaveBeenCalledWith(4)
      expect(viewport.scrollLeft).toBe(initialScroll + 50)
      viewport.dispatchEvent(new Event('lostpointercapture'))
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: '0' }))
      expect(full.style.width).toBe('800px')
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      expect(dialog.isConnected).toBe(false)
      expect(resource.dispose).not.toHaveBeenCalled()
      thumb.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      expect(document.querySelector('dialog[open]')).not.toBeNull()
      view.setMode('source')
      await settle()
      expect(document.querySelector('dialog')).toBeNull()
      expect(thumbnail()).toBeNull()
      expect(view.contentDOM.textContent).toContain('![图](assets/a.png)')
      expect(resource.dispose).toHaveBeenCalledTimes(1)
      expect(onEdit).not.toHaveBeenCalled()
    })

    it('drops the previous document lease even when the next file has identical Markdown', async () => {
      stubDialogs()
      const text = '前\n![图](assets/a.png)'
      const old = bitmap()
      const next = { ...bitmap(), url: 'blob:other-file' }
      const resolve = vi.fn().mockResolvedValueOnce(old).mockResolvedValue(next)
      const { view, thumbnail } = await mount(windowed, text, { imageResolver: resolve })
      thumbnail().dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      expect(document.querySelector('dialog[open]')).not.toBeNull()
      if (view instanceof SourceDocumentView)
        view.updateSource(new MemoryDocumentSource({ documentId: 'other', text }))
      else view.updateState(new EditorState({ doc: new MemoryTextDocument(text) }))
      expect(document.querySelector('dialog')).toBeNull()
      expect(old.dispose).toHaveBeenCalledTimes(1)
      await settle()
      expect(thumbnail().src).toBe(next.url)
      expect(resolve).toHaveBeenCalledTimes(2)
    })

    it('keeps preview mode read-only while allowing keyboard inspection', async () => {
      stubDialogs()
      const { view, thumbnail, selection, onEdit } = await mount(
        windowed,
        '前\n![图](assets/a.png)',
        {
          imageResolver: async () => bitmap(),
        },
      )
      view.setMode('preview')
      await settle()
      const initial = selection()
      thumbnail().click()
      expect(selection()).toEqual(initial)
      thumbnail().dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }))
      expect(document.querySelector('dialog[open]')).not.toBeNull()
      view.refreshResourceImages()
      expect(document.querySelector('dialog')).toBeNull()
      expect(onEdit).not.toHaveBeenCalled()
    })

    it('keeps raw SVG out of the DOM and displays only the host rasterization', async () => {
      const source = 'assets/safe.svg'
      const raw = bitmap('image/svg+xml')
      const resolver = vi.fn().mockResolvedValueOnce(raw).mockResolvedValueOnce(bitmap('image/png'))
      const { view, thumbnail } = await mount(windowed, '![图](' + source + ')', {
        imageSourceAllowed: (url) => url === source,
        imageResolver: resolver,
      })
      expect(raw.dispose).toHaveBeenCalledOnce()
      expect(view.contentDOM.querySelector('img, svg, object, iframe')).toBeNull()
      view.contentDOM.querySelector<HTMLInputElement>('.milkup-image-retry')!.click()
      await settle()
      expect(thumbnail().src).toBe('blob:host-preview')
    })

    it('passes dropped and pasted image files to the host in order and blocks readonly edits', async () => {
      const handler = vi.fn<ImagePasteHandler>()
      const { view, selection } = await mount(windowed, '第一行\n', { onImagePaste: handler })
      const gif = new File(['gif'], 'a.gif', { type: 'image/gif' })
      const bmp = new File(['bmp'], 'b.bmp', { type: 'image/bmp' })
      const svg = new File(['<svg/>'], 'c.svg', { type: 'image/svg+xml' })
      const transfer = {
        types: ['Files'],
        dropEffect: '',
        getData: vi.fn(),
        files: [gif, new File(['txt'], 'doc.txt', { type: 'text/plain' }), bmp, svg],
      }
      const drag = (type: string) => {
        const event = new MouseEvent(type, { bubbles: true, cancelable: true })
        Object.defineProperty(event, 'dataTransfer', { value: transfer })
        view.contentDOM.querySelector('[data-line="2"]')!.dispatchEvent(event)
        return event
      }
      expect(drag('dragover').defaultPrevented).toBe(true)
      expect(transfer.dropEffect).toBe('copy')
      const event = drag('drop')
      expect(event.defaultPrevented).toBe(true)
      expect(selection().head).toBe(4)
      expect(handler).toHaveBeenCalledWith(
        [gif, bmp, svg],
        expect.objectContaining({
          event,
          selection: { anchor: 4, head: 4 },
        }),
      )
      expect(transfer.getData).not.toHaveBeenCalled()
      const paste = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(paste, 'clipboardData', { value: transfer })
      view.inputDOM.dispatchEvent(paste)
      expect(handler.mock.calls[0]?.[1].signal.aborted).toBe(true)
      expect(handler).toHaveBeenLastCalledWith(
        [gif, bmp, svg],
        expect.objectContaining({ event: paste }),
      )
      view.setEditable(false)
      expect(handler.mock.calls[1]?.[1].signal.aborted).toBe(true)
      drag('drop')
      expect(handler).toHaveBeenCalledTimes(2)
    })
  })
}

it('retains overlapping window reads and releases the lease when the image scrolls out', async () => {
  const resource = bitmap()
  let done!: (value: typeof resource) => void
  const resolve = vi.fn(
    () =>
      new Promise<typeof resource>((accept) => {
        done = accept
      }),
  )
  const { view, thumbnail } = await mount(
    true,
    '前\n![图](assets/a.png)\n' + '后文\n'.repeat(120),
    {
      imageResolver: resolve,
    },
  )
  if (!(view instanceof SourceDocumentView)) throw new Error('Expected a source window')
  await view.renderVisibleWindow()
  expect(resolve).toHaveBeenCalledTimes(1)
  done(resource)
  await settle()
  const thumb = thumbnail()
  expect(thumb).toBeTruthy()
  await view.renderVisibleWindow()
  expect(thumbnail()).toBe(thumb)
  expect(resource.dispose).not.toHaveBeenCalled()
  await view.scrollToLine(90)
  await settle()
  expect(resource.dispose).toHaveBeenCalledTimes(1)
  expect(resolve).toHaveBeenCalledTimes(1)
})

it('copies only full-resolution PNG pixels from the dialog and reports a rejected write', async () => {
  stubDialogs()
  const drawImage = vi.fn()
  const png = new Blob(['rendered'], { type: 'image/png' })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage,
  } as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) => callback(png))
  const write = vi.fn(async (_items: unknown[]) => {})
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } })
  cleanup.push(() => {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
    else Reflect.deleteProperty(navigator, 'clipboard')
  })
  vi.stubGlobal(
    'ClipboardItem',
    class {
      constructor(readonly formats: Record<string, Promise<Blob>>) {}
    },
  )
  const { thumbnail } = await mount(false, '前\n![图](assets/a.png)', {
    imageResolver: async () => bitmap(),
  })
  thumbnail().click()
  expect(write).not.toHaveBeenCalled()
  thumbnail().dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
  const dialog = document.querySelector('dialog')!
  const image = dialog.querySelector('img')!
  Object.defineProperties(image, { complete: { value: true }, naturalWidth: { value: 800 } })
  const copy = dialog.querySelector<HTMLButtonElement>('[aria-label="复制图片"]')!
  dialog.querySelector<HTMLButtonElement>('[aria-label="缩小"]')!.click()
  copy.click()
  await settle()
  expect(drawImage).toHaveBeenCalledWith(image, 0, 0, 800, 600)
  const item = write.mock.calls[0]![0][0] as { formats: Record<string, Promise<Blob>> }
  expect(Object.keys(item.formats)).toEqual(['image/png'])
  await expect(item.formats['image/png']).resolves.toBe(png)
  expect(copy.textContent).toBe('已复制')
  write.mockRejectedValueOnce(new Error('clipboard denied'))
  dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true }))
  await settle()
  expect(write).toHaveBeenCalledTimes(2)
  expect(copy.textContent).toContain('复制失败')
})
