import { deflateSync } from 'node:zlib'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  ChangeSet,
  EditorState,
  MemoryDocumentSource,
  MemoryTextDocument,
  Selection,
} from '@milkup/core'
import {
  createDocumentPngImage,
  disposeDocumentPngImages,
  retainDocumentPngImages,
  documentPngResourceStats,
} from '@milkup/core/internal/document-png-image'
import {
  EditorView,
  SourceDocumentView,
  type DocumentPresentationConfig,
  type DocumentPresentationResponse,
} from '../index'

function chunk(type: string, data = new Uint8Array()): Uint8Array {
  const result = new Uint8Array(data.length + 12)
  const view = new DataView(result.buffer)
  view.setUint32(0, data.length)
  result.set(new TextEncoder().encode(type), 4)
  result.set(data, 8)
  let crc = 0xffffffff
  for (const byte of result.subarray(4, result.length - 4)) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  view.setUint32(result.length - 4, (crc ^ 0xffffffff) >>> 0)
  return result
}
function png(width: number, height: number): Uint8Array {
  const header = new Uint8Array(13)
  const view = new DataView(header.buffer)
  view.setUint32(0, width)
  view.setUint32(4, height)
  header[8] = 8
  header[9] = 6
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(new Uint8Array((width * 4 + 1) * height))),
    chunk('IEND'),
  ]
  const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0))
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.length
  }
  return result
}
const firstLine = 'diagram 原文😀'
const sourceText = `${firstLine}\r\nuntouched tail`
const views: Array<EditorView | SourceDocumentView> = []
interface DecodeCall {
  readonly image: HTMLImageElement
  readonly resolve: () => void
  readonly reject: (error: Error) => void
}
let decodes: DecodeCall[]
let created: string[]
let revoked: string[]
let blobs: Blob[]
let releases: Array<ReturnType<typeof vi.fn>>
let savedDecode: PropertyDescriptor | undefined
let savedCreate: PropertyDescriptor | undefined
let savedRevoke: PropertyDescriptor | undefined
beforeEach(() => {
  decodes = []
  created = []
  revoked = []
  blobs = []
  releases = []
  savedDecode = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'decode')
  savedCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
  savedRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
  Object.defineProperty(HTMLImageElement.prototype, 'decode', {
    configurable: true,
    value: function (this: HTMLImageElement): Promise<void> {
      return new Promise((resolve, reject) =>
        decodes.push({
          image: this,
          resolve: () => {
            Object.defineProperty(this, 'naturalWidth', { configurable: true, value: this.width })
            Object.defineProperty(this, 'naturalHeight', { configurable: true, value: this.height })
            resolve()
          },
          reject,
        }),
      )
    },
  })
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn((blob: Blob) => {
      blobs.push(blob)
      const url = `blob:private-png-${created.length}`
      created.push(url)
      return url
    }),
  })
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: vi.fn((url: string) => revoked.push(url)),
  })
})
afterEach(() => {
  for (const view of views.splice(0)) view.destroy()
  document.body.replaceChildren()
  for (const [owner, key, descriptor] of [
    [HTMLImageElement.prototype, 'decode', savedDecode],
    [URL, 'createObjectURL', savedCreate],
    [URL, 'revokeObjectURL', savedRevoke],
  ] as const) {
    if (descriptor) Object.defineProperty(owner, key, descriptor)
    else Reflect.deleteProperty(owner, key)
  }
  expect(new Set(revoked)).toEqual(new Set(created))
  expect(revoked).toHaveLength(created.length)
  for (const release of releases) expect(release).toHaveBeenCalledTimes(1)
  expect(documentPngResourceStats()).toEqual({ bytes: 0, images: 0, decodedOwners: 0 })
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
function resizeProbe() {
  const observed = new Map<Element, () => void>()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      private readonly targets = new Set<Element>()
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(element: Element) {
        this.targets.add(element)
        observed.set(element, () => this.callback([], this as unknown as ResizeObserver))
      }
      disconnect() {
        for (const target of this.targets) observed.delete(target)
        this.targets.clear()
      }
      unobserve(element: Element) {
        observed.delete(element)
        this.targets.delete(element)
      }
    },
  )
  return observed
}
async function settle() {
  for (let index = 0; index < 8; index++) {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0)
    else await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
}
function provider(width = 160, height = 96): DocumentPresentationConfig {
  return {
    provide: ({
      sourceIdentity: _identity,
      sourceVersion: _version,
      documentVersion,
      visibleFrom: _visibleFrom,
      visibleTo: _visibleTo,
      ...window
    }) => {
      const release = vi.fn()
      releases.push(release)
      const image = createDocumentPngImage({
        bytes: png(width, height),
        width,
        height,
        title: 'Private diagram',
        release,
      })
      return {
        declarations: [{ id: 'private-image-test', contexts: ['text'] }],
        request: {
          ...window,
          documentId: 'image-test',
          version: documentVersion ?? 0,
          contextKnown: true,
          protectedRanges: [],
          blocks: [],
          theme: 'light',
          target: 'screen',
        },
        result: {
          complete: true,
          fragments: [
            {
              from: 0,
              to: firstLine.length,
              layout: 'block',
              accessibleText: 'Private diagram',
              content: image,
            },
          ],
        },
      }
    },
  }
}
async function make(
  windowed: boolean,
  config: DocumentPresentationConfig | null = provider(),
  text = sourceText,
) {
  const parent = document.createElement('main')
  document.body.append(parent)
  const doc = new MemoryTextDocument(text)
  const view = windowed
    ? new SourceDocumentView({
        parent,
        mode: 'live',
        source: new MemoryDocumentSource({ documentId: 'image-test', document: doc }),
        ...(config && { documentPresentation: config }),
      })
    : new EditorView({
        parent,
        mode: 'live',
        state: new EditorState({ doc, selection: Selection.cursor(doc.length) }),
        ...(config && { documentPresentation: config }),
      })
  views.push(view)
  if (view instanceof SourceDocumentView) {
    const revealed = view.revealSelection(2, Selection.cursor(doc.length))
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(100)
    await revealed
  }
  await settle()
  return view
}
function visibleSource(view: EditorView | SourceDocumentView) {
  const line = view.contentDOM.querySelector<HTMLElement>('.milkup-line[data-line="1"]')
  expect(line?.textContent).toContain(firstLine)
  expect(line?.style.display).not.toBe('none')
  expect(line?.dataset.presentationCollapsed).not.toBe('true')
}
async function unchanged(view: EditorView | SourceDocumentView) {
  if (view instanceof EditorView) expect(view.state.doc.text).toBe(sourceText)
  else {
    expect(view.source.version).toBe(0)
    expect((await view.source.readLineWindow(1, 2)).text).toBe(sourceText)
  }
}
function destroy(view: EditorView | SourceDocumentView) {
  view.destroy()
  views.splice(views.indexOf(view), 1)
}

async function pendingPartialPng(windowed: boolean) {
  const base = provider()
  let finish!: () => Promise<void>
  let fail!: (error: Error) => void
  const provide = vi.fn<DocumentPresentationConfig['provide']>(base.provide)
  provide
    .mockImplementationOnce(async (window, options) => {
      const partial = await base.provide(window, options)
      return {
        ...partial,
        result: { ...partial.result, complete: false },
        continueAfterPaint: true,
      }
    })
    .mockImplementationOnce(
      (window, options) =>
        new Promise((resolve, reject) => {
          finish = async () => resolve(await base.provide(window, options))
          fail = reject
        }),
    )
  const view = await make(windowed, null)
  view.setDocumentPresentation({ provide })
  await settle()
  expect(provide).toHaveBeenCalledTimes(2)
  const signal = provide.mock.calls[1]![1].signal
  expect(signal.aborted).toBe(false)
  expect(decodes).toHaveLength(1)
  const first = decodes[0]!
  expect(view.contentDOM.querySelector('img')).toBeNull()
  return { view, provide, first, signal, finish, fail }
}

for (const windowed of [false, true]) {
  it(`keeps source until PNG decode and fits wide pixels without changing intrinsic dimensions (${windowed})`, async () => {
    const view = await make(windowed, provider(2100, 2))
    const release = releases.at(-1)!
    visibleSource(view)
    expect(view.contentDOM.querySelector('img')).toBeNull()
    expect(decodes).toHaveLength(1)
    expect(release).not.toHaveBeenCalled()
    decodes[0]!.resolve()
    await settle()
    const image = view.contentDOM.querySelector<HTMLImageElement>(
      '[data-document-presentation] img',
    )
    expect(image).toBe(decodes[0]!.image)
    expect(image?.width).toBe(2100)
    expect(image?.height).toBe(2)
    expect(image?.style.width).toBe('100%')
    expect(image?.style.height).toBe('auto')
    expect(image?.style.maxWidth).toBe('100%')
    expect(image?.parentElement?.style.width).toBe('100%')
    expect(image?.parentElement?.style.maxWidth).toBe('100%')
    expect(image?.closest<HTMLElement>('[data-document-png-view]')?.style.width).toBe('2100px')
    expect(image?.closest<HTMLElement>('[data-document-presentation]')?.style.overflow).toBe('auto')
    expect(blobs[0]?.type).toBe('image/png')
    expect(view.contentDOM.querySelector('script, svg, foreignObject')).toBeNull()
    await unchanged(view)
    view.setDocumentPresentation(undefined)
    await settle()
    visibleSource(view)
    expect(release).toHaveBeenCalledTimes(1)
    expect(revoked).toEqual(created)
  })

  it(`wide PNG controls preserve the image, document, focus and provider while changing display geometry (${windowed})`, async () => {
    const observed = resizeProbe()
    const config = provider(2100, 126)
    const provide = vi.fn(config.provide)
    const view = await make(windowed, { provide })
    decodes[0]!.resolve()
    await settle()
    const outer = view.contentDOM.querySelector<HTMLElement>('[data-document-png-view]')!
    const viewport = outer.querySelector<HTMLElement>('[data-document-png-viewport]')!
    const button = document.querySelector<HTMLButtonElement>('[data-document-png-scale]')!
    const controls = button.parentElement!
    const image = outer.querySelector('img')!
    const src = image.src
    const callCount = provide.mock.calls.length
    let width = 800
    vi.spyOn(outer, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, width, 100))
    expect(observed.has(outer)).toBe(true)
    observed.get(outer)!()
    await settle()
    expect(controls.hidden).toBe(false)
    expect(button.textContent).toBe('原始尺寸')
    expect(outer.dataset.documentPngView).toBe('fit')
    const pointer = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    expect(button.dispatchEvent(pointer)).toBe(false)
    button.focus()
    const key = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    expect(button.dispatchEvent(key)).toBe(true)
    button.click()
    await settle()
    expect(outer.dataset.documentPngView).toBe('natural')
    expect(button.textContent).toBe('适应宽度')
    expect(image.style.width).toBe('2100px')
    expect(image.style.height).toBe('auto')
    expect(image.style.maxWidth).toBe('none')
    expect(viewport.style.overflowX).toBe('auto')
    expect(viewport.tabIndex).toBe(0)
    expect(document.activeElement).toBe(button)
    // Scrollbar targeting and keyboard navigation remain native, not an edit.
    viewport.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    viewport.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    viewport.scrollLeft = 640
    button.click()
    await settle()
    expect(viewport.scrollLeft).toBe(0)
    expect(viewport.tabIndex).toBe(-1)
    expect(outer.dataset.documentPngView).toBe('fit')
    expect(image.style.width).toBe('100%')
    expect(image.src).toBe(src)
    expect(view.contentDOM.querySelector('img')).toBe(image)
    expect(provide).toHaveBeenCalledTimes(callCount)
    expect(decodes).toHaveLength(1)
    expect(created).toHaveLength(1)
    await unchanged(view)
    // A wider editor no longer needs a scale control; current focus stays in
    // the owned preview rather than being redirected into source editing.
    button.click()
    width = 2100
    observed.get(outer)!()
    await settle()
    expect(controls.hidden).toBe(true)
    expect(outer.dataset.documentPngView).toBe('fit')
    expect(document.activeElement).toBe(viewport)
    expect(provide).toHaveBeenCalledTimes(callCount)
    destroy(view)
    expect(observed.has(outer)).toBe(false)
    button.click()
    expect(outer.dataset.documentPngView).toBe('fit')
  })

  it(`a PNG already at natural width does not expose a scale control (${windowed})`, async () => {
    const observed = resizeProbe()
    const view = await make(windowed, provider(160, 96))
    decodes[0]!.resolve()
    await settle()
    const outer = view.contentDOM.querySelector<HTMLElement>('[data-document-png-view]')!
    vi.spyOn(outer, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 160, 96))
    observed.get(outer)!()
    const button = document.querySelector<HTMLButtonElement>('[data-document-png-scale]')!
    expect(button.parentElement?.hidden).toBe(true)
    button.click()
    expect(outer.dataset.documentPngView).toBe('fit')
    expect(outer.querySelector('img')?.style.width).toBe('100%')
    await unchanged(view)
  })

  it(`a long press activates once on click and cancellation does not activate (${windowed})`, async () => {
    const observed = resizeProbe()
    const view = await make(windowed, provider(2100, 126))
    decodes[0]!.resolve()
    await settle()
    const outer = view.contentDOM.querySelector<HTMLElement>('[data-document-png-view]')!
    const button = document.querySelector<HTMLButtonElement>('[data-document-png-scale]')!
    vi.spyOn(outer, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 100))
    observed.get(outer)!()
    await settle()

    button.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    await new Promise((resolve) => setTimeout(resolve, 1100))
    button.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0 }))
    expect(outer.dataset.documentPngView).toBe('fit')
    button.click()
    expect(outer.dataset.documentPngView).toBe('natural')
    button.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
    button.dispatchEvent(new Event('pointercancel', { bubbles: true }))
    expect(outer.dataset.documentPngView).toBe('natural')
    button.click()
    expect(outer.dataset.documentPngView).toBe('fit')
  })

  it(`decode failure keeps source and releases URL plus native lease (${windowed})`, async () => {
    const view = await make(windowed)
    const release = releases.at(-1)!
    decodes[0]!.reject(new Error('Controlled PNG decode failure'))
    await settle()
    visibleSource(view)
    expect(view.contentDOM.querySelector('img')).toBeNull()
    expect(view.dom.querySelector('[data-document-presentation-notice]')?.textContent).toBeTruthy()
    expect(revoked).toEqual(created)
    expect(release).toHaveBeenCalledTimes(1)
    expect(documentPngResourceStats()).toEqual({ bytes: 0, images: 0, decodedOwners: 0 })
    await unchanged(view)
    // Later cache teardown must not release failed native output a second time.
    view.setDocumentPresentation(undefined)
    await settle()
    expect(release).toHaveBeenCalledTimes(1)
  })

  it(`destroy while decoding releases all ownership and ignores late success (${windowed})`, async () => {
    const view = await make(windowed)
    const release = releases.at(-1)!
    const pending = decodes[0]!
    destroy(view)
    expect(release).toHaveBeenCalledTimes(1)
    expect(revoked).toEqual(created)
    pending.resolve()
    await settle()
    expect(view.contentDOM.querySelector('img')).toBeNull()
    expect(created).toHaveLength(1)
  })

  it(`decoded dimensions must match the accepted PNG header (${windowed})`, async () => {
    const view = await make(windowed)
    const release = releases.at(-1)!
    // The controlled decoder reports a raster different from the validated
    // IHDR. A successful decode promise alone must not hide the source.
    decodes[0]!.image.width++
    decodes[0]!.resolve()
    await settle()
    visibleSource(view)
    expect(view.contentDOM.querySelector('img')).toBeNull()
    expect(revoked).toEqual(created)
    expect(release).toHaveBeenCalledTimes(1)
    expect(documentPngResourceStats()).toEqual({ bytes: 0, images: 0, decodedOwners: 0 })
    await unchanged(view)
  })

  it(`Blob URL creation failure releases the unpublished native image (${windowed})`, async () => {
    vi.mocked(URL.createObjectURL).mockImplementation(() => {
      throw new Error('Controlled URL allocation failure')
    })
    const view = await make(windowed)
    visibleSource(view)
    expect(view.contentDOM.querySelector('img')).toBeNull()
    expect(created).toEqual([])
    expect(decodes).toEqual([])
    for (const release of releases) expect(release).toHaveBeenCalledTimes(1)
    expect(documentPngResourceStats()).toEqual({ bytes: 0, images: 0, decodedOwners: 0 })
  })

  it(`decode timeout releases native output and late success cannot revive it (${windowed})`, async () => {
    vi.useFakeTimers()
    try {
      const view = await make(windowed)
      const pending = decodes[0]!
      const release = releases.at(-1)!
      await vi.advanceTimersByTimeAsync(10_000)
      await settle()
      visibleSource(view)
      expect(view.contentDOM.querySelector('img')).toBeNull()
      expect(revoked).toEqual(created)
      expect(release).toHaveBeenCalledTimes(1)
      expect(documentPngResourceStats()).toEqual({ bytes: 0, images: 0, decodedOwners: 0 })
      pending.resolve()
      await settle()
      expect(view.contentDOM.querySelector('img')).toBeNull()
      expect(decodes).toHaveLength(1)
      expect(release).toHaveBeenCalledTimes(1)
      await unchanged(view)
    } finally {
      vi.useRealTimers()
    }
  })

  it(`a provider response arriving after destruction is disposed without decoding (${windowed})`, async () => {
    const base = provider()
    const pending: Array<{
      response: DocumentPresentationResponse
      resolve: (response: DocumentPresentationResponse) => void
    }> = []
    const config: DocumentPresentationConfig = {
      provide: async (window, options) => {
        const response = await base.provide(window, options)
        return await new Promise<DocumentPresentationResponse>((resolve) =>
          pending.push({ response, resolve }),
        )
      },
    }
    const view = await make(windowed, config)
    expect(pending.length).toBeGreaterThan(0)
    expect(created).toEqual([])
    destroy(view)
    for (const item of pending) item.resolve(item.response)
    await settle()
    expect(created).toEqual([])
    for (const release of releases) expect(release).toHaveBeenCalledTimes(1)
  })

  for (const outcome of ['provider error', 'image error']) {
    it(`shows a partial PNG and restores source on a later failure (${outcome}, ${windowed})`, async () => {
      const { view, provide, first, fail } = await pendingPartialPng(windowed)
      first.resolve()
      await settle()
      expect(view.contentDOM.querySelector('img')).toBe(first.image)
      expect(provide).toHaveBeenCalledTimes(2)
      const notice = () =>
        view.dom.querySelector('[data-document-presentation-notice]')?.textContent
      expect(notice()).toContain('正在逐步生成图表预览')
      if (outcome === 'image error') first.image.dispatchEvent(new Event('error'))
      else fail(new Error('Continuation failed'))
      await settle()
      expect(view.contentDOM.querySelector('img')).toBeNull()
      expect(view.contentDOM.dataset.documentPresentationStatus).toBe('fallback')
      expect(notice()).toBe('预览不可用，保留 Markdown 源码。')
      visibleSource(view)
      await unchanged(view)
    })
  }

  for (const firstPaint of ['pending', 'visible']) {
    it(`keeps the new document when a partial PNG continuation returns late (${firstPaint}, ${windowed})`, async () => {
      const { view, signal, first, finish } = await pendingPartialPng(windowed)
      if (firstPaint === 'visible') {
        first.resolve()
        await settle()
        expect(view.contentDOM.querySelector('img')).toBe(first.image)
      }
      const changedText = sourceText + ' changed'
      if (view instanceof SourceDocumentView) {
        view.updateSource(
          new MemoryDocumentSource({ documentId: 'next-document', text: changedText }),
        )
        await view.revealSelection(2, Selection.cursor(changedText.length))
      } else {
        view.updateState(
          new EditorState({
            doc: new MemoryTextDocument(changedText),
            selection: Selection.cursor(changedText.length),
          }),
        )
      }
      await settle()
      expect(signal.aborted).toBe(true)
      const next = decodes.at(-1)!
      expect(next).not.toBe(first)
      next.resolve()
      await settle()
      expect(view.contentDOM.querySelector('img')).toBe(next.image)
      const decodeCount = decodes.length
      if (firstPaint === 'pending') first.resolve()
      await finish()
      await settle()
      expect(first.image.isConnected).toBe(false)
      expect(view.contentDOM.querySelector('img')).toBe(next.image)
      expect(decodes).toHaveLength(decodeCount)
      expect(releases.at(-1)).toHaveBeenCalledTimes(1)
      expect(view.contentDOM.textContent).toContain('changed')
      if (view instanceof SourceDocumentView)
        expect((await view.source.readLineWindow(1, 2)).text).toBe(changedText)
      else expect(view.state.doc.text).toBe(changedText)
    })
  }

  it(`replacement keeps the previous PNG until the new image decodes then releases it (${windowed})`, async () => {
    let width = 160
    const config: DocumentPresentationConfig = {
      provide: (window, options) => provider(width).provide(window, options),
    }
    const view = await make(windowed, config)
    const originalRelease = releases.at(-1)!
    decodes[0]!.resolve()
    await settle()
    const original = decodes[0]!.image
    width = 200
    view.refreshDocumentPresentation()
    await settle()
    const nextRelease = releases.at(-1)!
    expect(decodes).toHaveLength(2)
    expect(view.contentDOM.querySelector('img')).toBe(original)
    expect(originalRelease).not.toHaveBeenCalled()
    expect(documentPngResourceStats().decodedOwners).toBe(2)
    decodes[1]!.resolve()
    await settle()
    expect(view.contentDOM.querySelector('img')).toBe(decodes[1]!.image)
    expect(originalRelease).toHaveBeenCalledTimes(1)
    expect(nextRelease).not.toHaveBeenCalled()
    expect(documentPngResourceStats().decodedOwners).toBe(1)
    await unchanged(view)
  })
}

for (const windowed of [false, true]) {
  it(`keeps a trusted PNG owner through cursor motion and editing its source (${windowed})`, async () => {
    const base = provider(2100, 126)
    const provide = vi.fn(base.provide)
    const view = await make(windowed, { ...base, provide, selectionIndependent: () => true })
    const first = decodes[0]!
    first.resolve()
    await settle()
    const image = view.contentDOM.querySelector('img')
    expect(image).toBe(first.image)
    const viewport = image!.parentElement!
    viewport.scrollLeft = 640
    const initialCalls = provide.mock.calls.length
    view.inputDOM.focus()
    for (const offset of [sourceText.length - 1, sourceText.length - 2, 2, 3, sourceText.length]) {
      if (view instanceof EditorView)
        view.updateState(view.state.applyTransaction({ selection: Selection.cursor(offset) }))
      else await view.revealSelection(offset < firstLine.length ? 1 : 2, Selection.cursor(offset))
      await settle()
      expect(provide).toHaveBeenCalledTimes(initialCalls)
      expect(decodes).toHaveLength(1)
      if (offset < firstLine.length) expect(view.contentDOM.querySelector('img')).toBeNull()
      else {
        expect(view.contentDOM.querySelector('img')).toBe(image)
        expect(viewport.scrollLeft).toBe(640)
      }
    }
    await unchanged(view)
  })
}

it('does not abort an in-flight trusted PNG on caret movement, but revokes it with its host config', async () => {
  const base = provider()
  let finish!: () => void
  let signal!: AbortSignal
  let independent = true
  const provide = vi.fn(async (window, options) => {
    signal = options.signal
    await new Promise<void>((resolve) => {
      finish = resolve
    })
    return base.provide(window, options)
  }) as DocumentPresentationConfig['provide'] & ReturnType<typeof vi.fn>
  const view = (await make(false, {
    provide,
    selectionIndependent: () => independent,
  })) as EditorView
  for (const offset of [2, 3, sourceText.length - 1]) {
    view.updateState(view.state.applyTransaction({ selection: Selection.cursor(offset) }))
    await settle()
    expect(signal.aborted).toBe(false)
  }
  expect(provide).toHaveBeenCalledTimes(1)
  finish()
  await settle()
  decodes[0]!.resolve()
  await settle()
  expect(view.contentDOM.querySelector('img')).toBe(decodes[0]!.image)
  independent = false
  view.setDocumentPresentation(undefined)
  await settle()
  expect(view.contentDOM.querySelector('img')).toBeNull()
  expect(revoked).toEqual(created)
})

for (const windowed of [false, true]) {
  it(`refreshes selection-dependent providers without decoding their cached host PNG again (${windowed})`, async () => {
    const base = provider()
    let first: Awaited<ReturnType<DocumentPresentationConfig['provide']>> | undefined
    const selections: number[] = []
    const provide: DocumentPresentationConfig['provide'] = async (window, options) => {
      selections.push(window.selection.head)
      const next = await base.provide(window, options)
      if (first) {
        disposeDocumentPngImages(next.result)
        retainDocumentPngImages(first.result)
        return { ...next, result: first.result }
      }
      first = next
      retainDocumentPngImages(first.result)
      return next
    }
    const view = await make(windowed, { provide, retainHostPng: () => true })
    decodes[0]!.resolve()
    await settle()
    const image = view.contentDOM.querySelector('img')!
    view.inputDOM.focus()
    for (const offset of [sourceText.length - 1, 2, sourceText.length]) {
      if (view instanceof EditorView)
        view.updateState(view.state.applyTransaction({ selection: Selection.cursor(offset) }))
      else await view.revealSelection(offset < firstLine.length ? 1 : 2, Selection.cursor(offset))
      await settle()
      expect(selections).toContain(offset)
      expect(decodes).toHaveLength(1)
      if (offset >= firstLine.length) expect(view.contentDOM.querySelector('img')).toBe(image)
    }
    expect(new Set(selections).size).toBeGreaterThanOrEqual(3)
    await unchanged(view)
    disposeDocumentPngImages(first!.result)
  })
}

it('withdraws stale selection-dependent text while keeping the authenticated image visible', async () => {
  const base = provider()
  let held: Awaited<ReturnType<DocumentPresentationConfig['provide']>> | undefined
  let finish!: () => void
  let calls = 0
  const view = (await make(false, {
    retainHostPng: () => true,
    provide: async (window, options) => {
      calls++
      if (calls === 2)
        await new Promise<void>((resolve) => {
          finish = resolve
        })
      const response = await base.provide(window, options)
      if (!held) {
        held = response
        retainDocumentPngImages(held.result)
      } else {
        disposeDocumentPngImages(response.result)
        retainDocumentPngImages(held.result)
      }
      return {
        ...response,
        result: {
          complete: true,
          fragments: [
            held.result.fragments[0]!,
            {
              from: firstLine.length + 2,
              to: sourceText.length - 2,
              layout: 'inline',
              accessibleText: 'selection output',
              content: { type: 'text', text: `selection-output-${window.selection.head}` },
            },
          ],
        },
      }
    },
  })) as EditorView
  decodes[0]!.resolve()
  await settle()
  const image = view.contentDOM.querySelector('img')
  expect(view.contentDOM.textContent).toContain(`selection-output-${sourceText.length}`)
  view.updateState(
    view.state.applyTransaction({ selection: Selection.cursor(sourceText.length - 1) }),
  )
  await settle()
  expect(calls).toBe(2)
  expect(view.contentDOM.querySelector('img')).toBe(image)
  expect(view.contentDOM.textContent).not.toContain('selection-output-')
  finish()
  await settle()
  expect(view.contentDOM.textContent).toContain(`selection-output-${sourceText.length - 1}`)
  expect(view.contentDOM.querySelector('img')).toBe(image)
  expect(decodes).toHaveLength(1)
  disposeDocumentPngImages(held!.result)
})

for (const windowed of [false, true]) {
  it(`scopes source/render/mixed strategy to the authenticated image without changing editor mode (${windowed})`, async () => {
    let mode: 'source' | 'preview' | 'live' = 'live'
    const base = provider()
    const provide = vi.fn(base.provide)
    const view = await make(windowed, {
      ...base,
      provide,
      selectionIndependent: () => true,
      retainHostPng: () => true,
      hostPngMode: () => mode,
    })
    decodes[0]!.resolve()
    await settle()
    const originalReadonly = view.inputDOM.readOnly
    const image = view.contentDOM.querySelector('img')
    expect(image).not.toBeNull()
    view.inputDOM.focus()
    const select = async (offset: number) => {
      if (view instanceof EditorView)
        view.updateState(view.state.applyTransaction({ selection: Selection.cursor(offset) }))
      else await view.revealSelection(offset < firstLine.length ? 1 : 2, Selection.cursor(offset))
      await settle()
    }
    await select(1)
    visibleSource(view)
    expect(view.contentDOM.querySelector('[data-document-presentation] img')).toBeNull()
    const before = provide.mock.calls.length
    mode = 'preview'
    await select(2)
    expect(view.contentDOM.querySelector('[data-document-presentation] img')).toBe(image)
    expect(view.inputDOM.readOnly).toBe(originalReadonly)
    expect(view.dom.dataset.mode).toBe('live')
    mode = 'source'
    await select(3)
    visibleSource(view)
    expect(view.contentDOM.querySelector('[data-document-presentation] img')).toBeNull()
    expect(view.inputDOM.readOnly).toBe(originalReadonly)
    mode = 'live'
    await select(1)
    expect(view.contentDOM.querySelector('[data-document-presentation] img')).toBeNull()
    const settingsButton = document.createElement('button')
    document.body.append(settingsButton)
    settingsButton.focus()
    await settle()
    expect(view.contentDOM.querySelector('[data-document-presentation] img')).toBe(image)
    view.inputDOM.focus()
    await settle()
    expect(view.contentDOM.querySelector('[data-document-presentation] img')).toBeNull()
    settingsButton.remove()
    await select(sourceText.length)
    expect(view.contentDOM.querySelector('[data-document-presentation] img')).toBe(image)
    expect(provide.mock.calls.length).toBe(before)
    expect(decodes).toHaveLength(1)
    await unchanged(view)
  })
}

const editingText =
  '# Title\r\n\r\n```mermaid\r\ngraph LR; A-->B\r\n```\r\n\r\n```mermaid\r\ngraph LR; C-->D\r\n```\r\nend'

function editingProvider(sourceOnly?: (from: number) => boolean) {
  const images = new Map<string, ReturnType<typeof createDocumentPngImage>>()
  let wait: Promise<void> | undefined
  let mode: 'live' | 'preview' | 'source' = 'preview'
  const provide = vi.fn<DocumentPresentationConfig['provide']>(
    async ({
      sourceIdentity: _id,
      sourceVersion,
      visibleFrom: _from,
      visibleTo: _to,
      documentVersion: _version,
      ...window
    }) => {
      await wait
      const blocks = Array.from(
        window.source.matchAll(/^```mermaid\r?\n[^\r\n]+\r?\n```[ \t]*(?=\r?$)/gmu),
        (match) => ({
          from: window.from + match.index!,
          to: window.from + match.index! + match[0].length,
          kind: 'fence' as const,
          info: 'mermaid',
          complete: true,
          contentRanges: [],
        }),
      )
      const rendered = blocks.filter((block) => !sourceOnly?.(block.from))
      const fragments = rendered.map((block) => {
        const source = window.source.slice(block.from - window.from, block.to - window.from)
        let image = images.get(source)
        if (!image) {
          const release = vi.fn()
          releases.push(release)
          image = createDocumentPngImage({
            bytes: png(16, 12),
            width: 16,
            height: 12,
            title: source,
            release,
          })
          images.set(source, image)
        }
        retainDocumentPngImages(image)
        return {
          from: block.from,
          to: block.to,
          layout: 'block' as const,
          accessibleText: source,
          content: image,
        }
      })
      return {
        declarations: [
          { id: 'private-image-test', contexts: ['fence'] as const, fenceLanguages: ['mermaid'] },
        ],
        request: {
          ...window,
          documentId: 'image-test',
          version: sourceVersion,
          contextKnown: true,
          protectedRanges: [],
          blocks,
          theme: 'light',
          target: 'screen',
        },
        result: { complete: true, fragments },
      }
    },
  )
  return {
    config: {
      provide,
      retainHostPng: () => true,
      selectionIndependent: () => true,
      hostPngFenceMode: () => mode,
    },
    hold(promise?: Promise<void>) {
      wait = promise
    },
    setMode(next: typeof mode) {
      mode = next
    },
    dispose() {
      for (const image of images.values()) disposeDocumentPngImages(image)
      images.clear()
    },
  }
}

it('reuses confirmed PNG decodes for unaffected fences after typing, including shifted ranges', async () => {
  const host = editingProvider()
  try {
    const view = (await make(false, host.config, editingText)) as EditorView
    expect(decodes).toHaveLength(2)
    for (const call of decodes) call.resolve()
    await settle()
    const mounted = () => Array.from(view.contentDOM.querySelectorAll('img'))
    const original = mounted()
    expect(original).toEqual(decodes.map((call) => call.image))
    const select = (offset: number) =>
      view.updateState(view.state.applyTransaction({ selection: Selection.cursor(offset) }))
    const beforeCursor = host.config.provide.mock.calls.length
    select('# Title'.length)
    view.inputDOM.focus()
    await settle()
    expect(mounted()).toEqual(original)
    const calls = host.config.provide.mock.calls.length
    expect(calls).toBe(beforeCursor)
    const type = (text: string) => {
      view.inputDOM.value = text
      view.inputDOM.dispatchEvent(new Event('input', { bubbles: true }))
    }
    const samples = []
    for (const word of [' a', ' b', ' c', ' d', ' e']) {
      const before = decodes.length
      type(word)
      await settle()
      const visible = mounted()
      samples.push({
        visible: visible.length,
        original: visible.filter((image) => original.includes(image)).length,
        newDecodes: decodes.length - before,
      })
      for (const call of decodes.slice(before)) call.resolve()
      await settle()
    }
    expect(samples).toEqual(Array(5).fill({ visible: 2, original: 2, newDecodes: 0 }))
    expect(host.config.provide.mock.calls.length).toBeGreaterThan(calls)
    expect(view.state.doc.text).toBe(editingText.replace('Title', 'Title a b c d e'))
    const offset = view.state.doc.text.indexOf('A-->B') + 1
    select(offset)
    type('X')
    await settle()
    expect(mounted()).toEqual([original[1]])
    expect(decodes).toHaveLength(3)
    decodes[2]!.resolve()
    await settle()
    expect(mounted()).toEqual([decodes[2]!.image, original[1]])
    expect(view.state.doc.text).toContain('AX-->B')
    view.updateState(view.state.undo())
    await settle()
    for (const call of decodes) call.resolve()
    await settle()
    expect(view.state.doc.text).toBe(editingText.replace('Title', 'Title a b c d e'))
    expect(mounted().map((img) => img.alt)).toEqual(original.map((img) => img.alt))
  } finally {
    host.dispose()
  }
})

it('withdraws prior pixels until the new edit is confirmed and restores source on rejection', async () => {
  const host = editingProvider()
  try {
    const view = (await make(false, host.config, editingText)) as EditorView
    for (const call of decodes) call.resolve()
    await settle()
    const original = Array.from(view.contentDOM.querySelectorAll('img'))
    expect(original).toHaveLength(2)
    let fail!: (reason: Error) => void
    host.hold(
      new Promise<void>((_, reject) => {
        fail = reject
      }),
    )
    view.inputDOM.value = '!'
    view.inputDOM.dispatchEvent(new Event('input', { bubbles: true }))
    await settle()
    expect(view.contentDOM.querySelectorAll('img')).toHaveLength(0)
    expect(view.contentDOM.textContent).toContain('graph LR; A-->B')
    const buttons = document.querySelectorAll<HTMLButtonElement>('[data-document-png-scale]')
    expect(Array.from(buttons).every((button) => button.parentElement?.hidden)).toBe(true)
    fail(new Error('current version rejected'))
    await settle()
    expect(view.contentDOM.dataset.documentPresentationStatus).toBe('fallback')
    expect(view.contentDOM.querySelectorAll('img')).toHaveLength(0)
    expect(revoked).toEqual(expect.arrayContaining(created))
    expect(view.state.doc.text).toBe(editingText + '!')
  } finally {
    host.dispose()
  }
})

it('ignores late edit responses and isolates an equal-text document switch', async () => {
  const host = editingProvider()
  try {
    const view = (await make(false, host.config, editingText)) as EditorView
    for (const call of decodes) call.resolve()
    await settle()
    const mounted = () => Array.from(view.contentDOM.querySelectorAll('img'))
    const initial = mounted()
    expect(initial).toHaveLength(2)
    const queue = async (value: string) => {
      let finish!: () => void
      host.hold(
        new Promise<void>((resolve) => {
          finish = resolve
        }),
      )
      view.inputDOM.value = value
      view.inputDOM.dispatchEvent(new Event('input', { bubbles: true }))
      await settle()
      return finish
    }
    const first = await queue('x')
    const second = await queue('y')
    first()
    await settle()
    expect(mounted()).toEqual([])
    second()
    await settle()
    expect(mounted()).toEqual(initial)
    expect(decodes).toHaveLength(2)
    const third = await queue('z')
    const count = host.config.provide.mock.calls.length
    const text = view.state.doc.text
    host.hold()
    view.updateState(
      new EditorState({ doc: new MemoryTextDocument(text), selection: view.state.selection }),
    )
    await settle()
    expect(host.config.provide.mock.calls.length).toBeGreaterThan(count)
    expect(mounted()).toEqual([])
    expect(decodes).toHaveLength(4)
    for (const call of decodes.slice(2)) call.resolve()
    await settle()
    const next = mounted()
    expect(next).toEqual(decodes.slice(2).map((call) => call.image))
    third()
    await settle()
    expect(mounted()).toEqual(next)
    expect(view.state.doc.text).toBe(editingText + 'xyz')
  } finally {
    host.dispose()
  }
})

it('applies the current fence mode and native image errors to a reused PNG after an edit', async () => {
  const host = editingProvider()
  try {
    const view = (await make(false, host.config, editingText)) as EditorView
    for (const call of decodes) call.resolve()
    await settle()
    view.inputDOM.value = '!'
    view.inputDOM.dispatchEvent(new Event('input'))
    await settle()
    const first = decodes[0]!.image
    const second = decodes[1]!.image
    const mounted = () => Array.from(view.contentDOM.querySelectorAll('img'))
    expect(mounted()).toEqual([first, second])
    const inside = editingText.indexOf('A-->B') + 1
    view.inputDOM.focus()
    view.updateState(view.state.applyTransaction({ selection: Selection.cursor(inside) }))
    await settle()
    expect(mounted()).toEqual([first, second])
    host.setMode('live')
    view.refreshDocumentPresentation()
    await settle()
    expect(mounted()).toEqual([second])
    host.setMode('source')
    view.refreshDocumentPresentation()
    await settle()
    expect(mounted()).toEqual([])
    host.setMode('preview')
    view.refreshDocumentPresentation()
    await settle()
    expect(mounted()).toEqual([first, second])
    first.dispatchEvent(new Event('error'))
    await settle()
    expect(mounted()).toEqual([second])
    expect(view.contentDOM.textContent).toContain('graph LR; A-->B')
    expect(view.contentDOM.dataset.documentPresentationStatus).toBe('fallback')
    expect(view.state.doc.text).toBe(editingText + '!')
  } finally {
    host.dispose()
  }
})

it('requires a new decode when the current fence has identical bytes but a different PNG handle', async () => {
  const host = editingProvider()
  try {
    const view = (await make(false, host.config, editingText)) as EditorView
    for (const call of decodes) call.resolve()
    await settle()
    host.dispose()
    view.inputDOM.value = '!'
    view.inputDOM.dispatchEvent(new Event('input'))
    await settle()
    expect(view.contentDOM.querySelectorAll('img')).toHaveLength(0)
    expect(decodes).toHaveLength(4)
    for (const call of decodes.slice(2)) call.resolve()
    await settle()
    expect(Array.from(view.contentDOM.querySelectorAll('img'))).toEqual(
      decodes.slice(2).map((call) => call.image),
    )
  } finally {
    host.dispose()
  }
})

it('does not extend the decoded PNG lifetime across repeated unconfirmed edits', async () => {
  vi.useFakeTimers()
  const host = editingProvider()
  try {
    const view = (await make(false, host.config, editingText)) as EditorView
    for (const call of decodes) call.resolve()
    await settle()
    const images = [...created]
    let finish!: () => void
    host.hold(
      new Promise<void>((resolve) => {
        finish = resolve
      }),
    )
    const type = (value: string) => {
      view.inputDOM.value = value
      view.inputDOM.dispatchEvent(new Event('input'))
    }
    type('1')
    await settle()
    expect(view.contentDOM.querySelector('img')).toBeNull()
    expect(documentPngResourceStats().decodedOwners).toBe(2)
    await vi.advanceTimersByTimeAsync(6000)
    type('2')
    await settle()
    await vi.advanceTimersByTimeAsync(4001)
    expect(documentPngResourceStats().decodedOwners).toBe(0)
    expect(revoked).toEqual(expect.arrayContaining(images))
    finish()
    await settle()
    expect(decodes).toHaveLength(4)
    expect(view.contentDOM.querySelector('img')).toBeNull()
    for (const call of decodes.slice(2)) call.resolve()
    await settle()
    expect(view.contentDOM.querySelectorAll('img')).toHaveLength(2)
  } finally {
    host.dispose()
    vi.useRealTimers()
  }
})

const pendingFence = '```mermaid\ngraph LR; A-->B\n```'
const pendingDocument = `${pendingFence}\nuntouched tail`
function pendingProvider(): DocumentPresentationConfig {
  const base = provider()
  return {
    ...base,
    retainHostPng: () => true,
    selectionIndependent: () => true,
    hostPngMode: () => 'preview',
    hostPendingFence: (source) => source === pendingFence,
    provide: async (window, options) => {
      const response = await base.provide(window, options)
      return {
        ...response,
        result: {
          ...response.result,
          fragments: response.result.fragments.map((f) => ({ ...f, to: pendingFence.length })),
        },
      }
    },
  }
}
const pendingSelector = '[data-presentation-pending=true]'
const maskSelector = '[data-presentation-pending-source=true]'

function previewFirstFence(view: EditorView | SourceDocumentView) {
  const select = view.dom.querySelector<HTMLSelectElement>('[data-mermaid-fence-mode]')!
  expect(select.value).toBe('source')
  select.value = 'preview'
  select.dispatchEvent(new Event('change', { bubbles: true }))
}

for (const windowed of [false, true]) {
  for (const trailing of ['', ' \t']) {
    const scenario = `windowed=${windowed}, trailing=${!!trailing}`
    it(`masks one fence from source to preview through render and decode (${scenario})`, async () => {
      const text = editingText.replace('```\r\n\r\n', '```' + trailing + '\r\n\r\n')
      const from = text.indexOf('```mermaid')
      const to = text.indexOf('\r\n\r\n', from)
      let mode: 'source' | 'live' | 'preview' = 'source'
      const host = editingProvider((start) => start === from && mode === 'source')
      let finish!: () => void
      const gate = new Promise<void>((resolve) => {
        finish = resolve
      })
      try {
        const view = await make(
          windowed,
          {
            ...host.config,
            hostPngFenceMode: (fence) => (fence.from === from && fence.to === to ? mode : 'live'),
            setHostPngFenceMode: (fence, next) => {
              if (fence.from !== from || fence.to !== to) return false
              mode = next
              return true
            },
            hostPendingFence: (source) => source === text.slice(from, to),
          },
          text,
        )
        expect(decodes).toHaveLength(1)
        decodes[0]!.resolve()
        await settle()
        const neighbour = decodes[0]!.image
        expect(view.contentDOM.querySelector('img')).toBe(neighbour)
        expect(view.contentDOM.querySelector(maskSelector)).toBeNull()
        host.hold(gate)
        previewFirstFence(view)
        await settle()
        expect(view.contentDOM.querySelector(pendingSelector)?.getAttribute('role')).toBe('status')
        expect(view.contentDOM.querySelectorAll(maskSelector)).toHaveLength(3)
        expect(view.contentDOM.querySelector('img')).toBe(neighbour)
        finish()
        await settle()
        expect(decodes).toHaveLength(2)
        expect(view.contentDOM.querySelectorAll(maskSelector)).toHaveLength(3)
        decodes[1]!.resolve()
        await settle()
        expect(view.contentDOM.querySelector(pendingSelector)).toBeNull()
        expect(view.contentDOM.querySelector(maskSelector)).toBeNull()
        expect(view.contentDOM.querySelector('img')).toBe(decodes[1]!.image)
        expect(view.contentDOM.contains(neighbour)).toBe(true)
      } finally {
        finish()
        await settle()
        host.dispose()
      }
    })
  }
}

for (const outcome of ['disabled', 'empty', 'diagnostic']) {
  it(`leaves source available on a per-fence preview fallback (${outcome})`, async () => {
    const host = editingProvider(() => true)
    let mode: 'source' | 'preview' | 'live' = 'source'
    try {
      const view = await make(
        false,
        {
          ...host.config,
          retainHostPng: () => outcome !== 'disabled',
          hostPngFenceMode: () => mode,
          setHostPngFenceMode: (_, next) => {
            mode = next
            return true
          },
          hostPendingFence: (source) => source === pendingFence,
          provide: async (...args) => {
            const response = await host.config.provide(...args)
            if (mode !== 'preview' || outcome !== 'diagnostic') return response
            return {
              ...response,
              result: {
                complete: true,
                fragments: [
                  {
                    from: 0,
                    to: pendingFence.length,
                    layout: 'block',
                    status: 'error',
                    accessibleText: 'Invalid diagram',
                    content: { type: 'code', children: [{ type: 'text', text: pendingFence }] },
                  },
                ],
              },
            }
          },
        },
        pendingDocument,
      )
      previewFirstFence(view)
      if (outcome === 'disabled') expect(view.contentDOM.querySelector(maskSelector)).toBeNull()
      await settle()
      expect(view.contentDOM.querySelector(maskSelector)).toBeNull()
      expect(view.contentDOM.textContent).toContain('graph LR; A-->B')
      const error = view.dom.querySelector<HTMLElement>('.milkup-mermaid-fence-error')!
      expect(error.hidden).toBe(outcome !== 'diagnostic')
      if (!error.hidden) expect(error.textContent).toContain('Invalid diagram')
    } finally {
      host.dispose()
    }
  })
}

for (const windowed of [false, true]) {
  it(`keeps source layout masked until actual PNG decode, then prioritizes the same image (${windowed})`, async () => {
    let finish!: () => void
    const gate = new Promise<void>((resolve) => {
      finish = resolve
    })
    const base = pendingProvider()
    const view = await make(
      windowed,
      {
        ...base,
        provide: async (...args) => {
          await gate
          return base.provide(...args)
        },
      },
      pendingDocument,
    )
    expect(view.contentDOM.querySelector(pendingSelector)?.getAttribute('role')).toBe('status')
    expect(view.contentDOM.querySelectorAll(maskSelector)).toHaveLength(3)
    expect(view.contentDOM.querySelector('img')).toBeNull()
    expect(view.contentDOM.textContent).toContain('untouched tail')
    finish()
    await settle()
    expect(decodes).toHaveLength(1)
    expect(view.contentDOM.querySelector(pendingSelector)).not.toBeNull()
    decodes[0]!.resolve()
    await settle()
    const image = view.contentDOM.querySelector('img')
    expect(image).not.toBeNull()
    expect(view.contentDOM.querySelector(pendingSelector)).toBeNull()
    expect(view.contentDOM.querySelector(maskSelector)).toBeNull()
    view.dom.dispatchEvent(new Event('scroll'))
    await settle()
    expect(view.contentDOM.querySelector('img')).toBe(image)
    expect(decodes).toHaveLength(1)
  })
  for (const mode of ['source', 'live'] as const) {
    it(`never masks intentional ${mode} strategy (${windowed})`, async () => {
      const view = await make(
        windowed,
        { ...pendingProvider(), hostPngMode: () => mode },
        pendingDocument,
      )
      expect(view.contentDOM.querySelector(maskSelector)).toBeNull()
    })
  }
  it(`does not mask an untrusted or ordinary fence (${windowed})`, async () => {
    for (const config of [
      { ...pendingProvider(), retainHostPng: () => false },
      { ...pendingProvider(), hostPendingFence: () => false },
    ]) {
      const view = await make(windowed, config, pendingDocument)
      expect(view.contentDOM.querySelector(maskSelector)).toBeNull()
    }
  })
  it(`restores recoverable source after real provider rejection and decode failure (${windowed})`, async () => {
    const rejected = await make(
      windowed,
      {
        ...pendingProvider(),
        provide: async () => {
          throw new Error('controlled renderer failure')
        },
      },
      pendingDocument,
    )
    expect(rejected.contentDOM.querySelector(maskSelector)).toBeNull()
    expect(rejected.contentDOM.textContent).toContain('graph LR; A-->B')
    const view = await make(windowed, pendingProvider(), pendingDocument)
    expect(view.contentDOM.querySelector(pendingSelector)).not.toBeNull()
    decodes.at(-1)!.reject(new Error('controlled decode failure'))
    await settle()
    expect(view.contentDOM.querySelector(maskSelector)).toBeNull()
    expect(view.contentDOM.textContent).toContain('graph LR; A-->B')
  })
  it(`restores source on disable and ignores late decode after concurrent close (${windowed})`, async () => {
    const view = await make(windowed, pendingProvider(), pendingDocument)
    const pending = decodes.at(-1)!
    expect(view.contentDOM.querySelector(pendingSelector)).not.toBeNull()
    view.setDocumentPresentation(undefined)
    await settle()
    expect(view.contentDOM.querySelector(maskSelector)).toBeNull()
    expect(view.contentDOM.textContent).toContain('graph LR; A-->B')
    destroy(view)
    pending.resolve()
    await settle()
    expect(view.contentDOM.querySelector(pendingSelector)).toBeNull()
  })
  it(`decode timeout restores source rather than an indefinite loading mask (${windowed})`, async () => {
    vi.useFakeTimers()
    try {
      const view = await make(windowed, pendingProvider(), pendingDocument)
      expect(view.contentDOM.querySelector(pendingSelector)).not.toBeNull()
      await vi.advanceTimersByTimeAsync(10_000)
      await settle()
      expect(view.contentDOM.querySelector(maskSelector)).toBeNull()
      expect(view.contentDOM.textContent).toContain('graph LR; A-->B')
    } finally {
      vi.useRealTimers()
    }
  })
}

for (const windowed of [false, true]) {
  it(`clears and reinstates pending presentation for explicit strategy and theme invalidation (${windowed})`, async () => {
    let mode: 'preview' | 'source' | 'live' = 'preview'
    const config = { ...pendingProvider(), hostPngMode: () => mode }
    const view = await make(windowed, config, pendingDocument)
    const late = decodes.at(-1)!
    expect(view.contentDOM.querySelector(pendingSelector)).not.toBeNull()
    mode = 'source'
    view.setDocumentPresentation(config)
    await settle()
    expect(view.contentDOM.querySelector(maskSelector)).toBeNull()
    late.resolve()
    await settle()
    expect(view.contentDOM.querySelector('img')).toBeNull()
    mode = 'preview'
    view.setDocumentPresentation(config)
    await settle()
    expect(view.contentDOM.querySelector(pendingSelector)).not.toBeNull()
    const active = decodes.at(-1)!
    // A new config represents changed renderer/theme identity; obsolete decode
    // cannot replace the new generation's loading state.
    view.setDocumentPresentation({ ...config })
    await settle()
    active.resolve()
    await settle()
    expect(view.contentDOM.querySelector('img')).toBeNull()
    expect(view.contentDOM.querySelector(pendingSelector)).not.toBeNull()
    decodes.at(-1)!.resolve()
    await settle()
    expect(view.contentDOM.querySelector('img')).not.toBeNull()
    expect(view.contentDOM.querySelector(maskSelector)).toBeNull()
  })
}
it('source edits invalidate a pending fence without resurrecting obsolete source on late decode', async () => {
  const view = (await make(false, pendingProvider(), pendingDocument)) as EditorView
  const late = decodes[0]!
  view.updateState(
    view.state.applyTransaction({
      changes: ChangeSet.of([
        { from: 0, to: pendingDocument.length, insert: 'ordinary new document' },
      ]),
    }),
  )
  await settle()
  expect(view.contentDOM.querySelector(maskSelector)).toBeNull()
  late.resolve()
  await settle()
  expect(view.contentDOM.textContent).not.toContain('graph LR')
  expect(view.state.doc.text).toBe('ordinary new document')
})
