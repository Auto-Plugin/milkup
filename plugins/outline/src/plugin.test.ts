import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  SdkPluginUiHost,
  SdkPluginUiNode,
  SdkDocumentScanEvent,
  SdkDocumentScanHeading,
  SdkDocumentScanner,
  SdkDocumentScanRequest,
  SdkTemporaryStore,
} from '@milkup/plugin-sdk'
import plugin from './plugin'

afterEach(async () => {
  await plugin.deactivate()
})

function heading(
  title: string,
  line: number,
  level = 1,
  from = line * 100,
): SdkDocumentScanHeading {
  return {
    id: `${from}`,
    kind: 'heading',
    from,
    to: from + title.length,
    line,
    lineOffset: 0,
    level,
    label: title,
    labelFrom: from,
    labelTo: from + title.length,
  }
}
function storage() {
  const pages = new Map<string, string>()
  let maximumValueBytes = 0
  const get = vi.fn(async (key: string) => pages.get(key) ?? null)
  const set = vi.fn(async (key: string, value: string) => {
    maximumValueBytes = Math.max(maximumValueBytes, new TextEncoder().encode(value).length)
    expect(maximumValueBytes).toBeLessThanOrEqual(256 * 1024)
    pages.set(key, value)
  })
  const dispose = vi.fn(async () => {
    pages.clear()
  })
  const store: SdkTemporaryStore = {
    get,
    set,
    getMany: async (keys) => {
      const values = await Promise.all(keys.map(get))
      if (
        values.reduce((total, value) => total + new TextEncoder().encode(value ?? '').length, 0) >
        256 * 1024
      )
        throw new Error('batch budget exceeded')
      return values
    },
    setMany: async (entries) => {
      expect(
        entries.reduce((total, entry) => total + new TextEncoder().encode(entry.value).length, 0),
      ).toBeLessThanOrEqual(256 * 1024)
      for (const { key, value } of entries) await set(key, value)
    },
    dispose,
  }
  return { store, pages, get, set, dispose, maximumValueBytes: () => maximumValueBytes }
}
let hostDocument = { documentId: 'doc', version: 1 }

function scanResult(
  items: readonly SdkDocumentScanHeading[],
  totalLines: number,
  request: SdkDocumentScanRequest,
  reason = 'complete' as 'complete' | 'cancelled' | 'invalidated' | 'truncated',
  source = hostDocument,
): SdkDocumentScanner {
  const fromLine = request.fromLine ?? 1
  const toLine = Math.min(totalLines, request.toLine ?? totalLines)
  const selected = items.filter((item) => item.line >= fromLine && item.line <= toLine)
  const scannedLineCount = Math.max(0, toLine - fromLine + 1)
  const common = {
    scanId: 'test',
    ...source,
    scannedLineCount,
    totalLineCount: totalLines,
    resultCount: selected.length,
  }
  return {
    cancel: vi.fn(async () => {}),
    async *[Symbol.asyncIterator]() {
      for (let start = 0; start < selected.length; start += 128)
        yield { ...common, type: 'batch', items: selected.slice(start, start + 128) }
      yield { ...common, type: 'done', reason, complete: reason === 'complete' }
    },
  }
}
const unexpectedHostCall = async (): Promise<never> => {
  throw new Error('Unexpected host operation in outline fixture')
}

function setup(
  items: readonly SdkDocumentScanHeading[],
  lines: number,
  customScan?: (request: SdkDocumentScanRequest) => SdkDocumentScanner,
) {
  const stores: ReturnType<typeof storage>[] = []
  const scan = vi.fn(customScan ?? ((request) => scanResult(items, lines, request)))
  const revealLocation = vi.fn<SdkPluginUiHost['revealLocation']>(async () => {})
  const requestUpdate = vi.fn(async () => {})
  const createTemporaryStore = vi.fn(async () => {
    const value = storage()
    stores.push(value)
    return value.store
  })
  const lifecycle = plugin.activate({
    pluginId: 'outline',
    permissions: ['document:read'],
    host: {
      document: {
        scan,
        readWindow: unexpectedHostCall,
        invalidatePresentation: unexpectedHostCall,
      },
      storage: {
        getItem: async () => null,
        setItem: async () => {},
        removeItem: async () => {},
        createTemporaryStore,
      },
      ui: {
        revealLine: unexpectedHostCall,
        requestUpdate,
        revealLocation,
        open: unexpectedHostCall,
        notify: unexpectedHostCall,
      },
    },
  })
  return { scan, revealLocation, stores, requestUpdate, createTemporaryStore, lifecycle }
}
function render(
  documentId = 'doc',
  version = 1,
  activeLine?: number,
  virtual?: { from: number; to: number },
  mode: 'source' | 'live' = 'live',
): unknown {
  hostDocument = { documentId, version }
  return plugin.renderers['outline-panel']({
    node: {
      phase: 'update',
      documentId,
      documentVersion: version,
      viewMode: mode,
      ...(activeLine === undefined
        ? {}
        : { viewport: { activeLine, fromLine: activeLine, toLine: activeLine } }),
      ...(virtual
        ? {
            virtualViewport: {
              id: 'outline',
              fromIndex: virtual.from,
              toIndex: virtual.to,
              userInitiated: true,
            },
          }
        : {}),
    },
  })
}
function text(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
    return String(value)
  if (!value || typeof value !== 'object') return ''
  const node = value as { text?: string; children?: unknown[] }
  return node.text ?? node.children?.map(text).join('') ?? ''
}
interface Element {
  text?: string
  attributes: Record<string, string>
  action?: { command: string; input?: unknown }
}
function elements(value: unknown, match: (item: Element) => boolean): Element[] {
  if (!value || typeof value !== 'object') return []
  const node = value as Element & { children?: unknown[] }
  const element = { ...node, attributes: node.attributes ?? {} }
  return [
    ...(match(element) ? [element] : []),
    ...(node.children ?? []).flatMap((child) => elements(child, match)),
  ]
}
function action(value: unknown, command: string, title?: string) {
  const result = elements(
    value,
    (element) =>
      element.action?.command === command && (title === undefined || element.text === title),
  )[0]?.action?.input
  expect(result).toBeDefined()
  return result
}
function activeTitle(value: unknown): string | undefined {
  return elements(value, (element) => element.attributes['aria-current'] === 'location')[0]?.text
}
function rows(value: unknown) {
  return elements(value, (element) => element.attributes.role === 'treeitem')
}
// This waits for indexing and an initial slice. Cross-range callers must also
// await their expected visible state; the final slice refresh is asynchronous.
async function complete(id = 'doc', version = 1) {
  await vi.waitFor(() => expect(text(render(id, version))).toContain('全文索引完成'), {
    timeout: 10000,
  })
  await vi.waitFor(() => expect(rows(render(id, version)).length).toBeGreaterThan(0), {
    timeout: 10000,
  })
}
function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('complete paged outline index', () => {
  it('reuses a complete collapsed root list without losing duplicate targets or local folds', async () => {
    const source = Array.from({ length: 18000 }, (_, i) =>
      heading(
        i % 15 === 0 ? 'Duplicate' : `Dense ${i}`,
        i * 2 + 1,
        i % 900 === 0 ? 1 : i % 30 === 0 ? 2 : 3 + (i % 4),
      ),
    )
    const env = setup(source, 36001)
    render('doc', 1, 18004)
    await complete()
    const store = env.stores[0]!
    const links = () => elements(render(), (e) => e.action?.command === 'outline.gotoHeading')
    const collapse = async () => {
      await plugin.commands['outline.collapseAll']()
      await vi.waitFor(() => expect(links()).toHaveLength(20))
      expect(links().map((e) => e.action?.input)).toMatchObject(
        Array.from({ length: 20 }, (_, i) => ({ ordinal: i * 900, line: i * 1800 + 1 })),
      )
    }
    await collapse()
    expect(links()[10]?.attributes['aria-current']).toBe('location')
    const toggle = elements(render(), (e) => e.action?.command === 'outline.toggleHeading')[10]!
    await plugin.commands['outline.toggleHeading']({}, toggle.action!.input)
    await vi.waitFor(() => expect(links().length).toBeGreaterThan(20))
    await plugin.commands['outline.expandAll']()
    await vi.waitFor(() => expect(links()).toHaveLength(160))
    render('doc', 1, 1)
    await vi.waitFor(() => expect(links()[0]?.attributes['aria-current']).toBe('location'))
    store.get.mockClear()
    await collapse()
    expect(store.get).not.toHaveBeenCalled()
    expect(links()[0]?.attributes['aria-current']).toBe('location')
    await plugin.commands['outline.gotoHeading']({}, links()[10]!.action!.input)
    expect(env.revealLocation).toHaveBeenCalledWith(
      { documentId: 'doc', version: 1, from: source[9000]!.from },
      { signal: expect.any(AbortSignal) },
    )
    await vi.waitFor(() => expect(links()[10]?.attributes['aria-current']).toBe('location'))
  }, 15000)

  it('keeps preamble text unselected and respects a smaller viewport when revisiting roots', async () => {
    setup(
      [
        heading('A', 12),
        heading('Child', 16, 2),
        heading('B', 21),
        heading('C', 25),
        heading('Child', 27, 2),
      ],
      30,
    )
    render('doc', 1, 1)
    await complete()
    await plugin.commands['outline.collapseAll']()
    await vi.waitFor(() => expect(rows(render())).toHaveLength(3))
    await plugin.commands['outline.expandAll']()
    await vi.waitFor(() => expect(rows(render())).toHaveLength(5))
    await plugin.commands['outline.collapseAll']()
    await vi.waitFor(() => expect(rows(render())).toHaveLength(3))
    expect(activeTitle(render())).toBeUndefined()
    render('doc', 1, 1, { from: 1, to: 3 })
    await vi.waitFor(() => expect(rows(render())).toHaveLength(2))
    expect(
      elements(render(), (e) => e.action?.command === 'outline.gotoHeading').map((e) => e.text),
    ).toEqual(['B', 'C'])
    render('doc', 1, 30)
    await vi.waitFor(() => expect(activeTitle(render())).toBe('C'))
    render('doc', 1, 16)
    await vi.waitFor(() => expect(activeTitle(render())).toBe('A'))
  })

  it('echoes only immutable rows of the same unfocused window while a new range is pending', async () => {
    setup(
      Array.from({ length: 220 }, (_, i) => heading('Duplicate', i + 1)),
      220,
    )
    render()
    await complete()
    await vi.waitFor(() => expect(rows(render())).toHaveLength(160))
    const update = (changes: SdkPluginUiNode = {}) =>
      plugin.renderers['outline-panel']({
        nodeType: 'ui:sidebar-panel',
        node: {
          phase: 'update',
          visible: true,
          documentId: 'doc',
          documentVersion: 1,
          viewMode: 'live',
          selectionRevision: 9,
          viewport: { fromLine: 1, toLine: 20, activeLine: 1 },
          ...changes,
        },
      })
    const next = {
      virtualViewport: { id: 'outline', fromIndex: 20, toIndex: 180, userInitiated: true },
    }
    const input = (value: unknown) => action(value, 'outline.gotoHeading')
    const first = update()
    const original = input(first)
    const echo = update(next)
    expect(echo).not.toBe(first)
    expect(input(echo)).toBe(original)
    expect(Object.isFrozen(original)).toBe(true)
    expect(input(update(next))).toBe(original)
    const changed = input(update({ ...next, selectionRevision: 10 }))
    expect(changed).not.toBe(original)
    expect(input(update({ ...next, viewMode: 'source', selectionRevision: 10 }))).not.toBe(changed)
    update({ phase: 'focus' })
    expect(input(update(next))).not.toBe(input(update(next)))
    update({ phase: 'blur' })
    const visible = input(update(next))
    update({ ...next, visible: false })
    expect(input(update(next))).not.toBe(visible)
    await vi.waitFor(() =>
      expect(input(update(next))).toMatchObject({ documentId: 'doc', version: 1, ordinal: 20 }),
    )
    const active = { ...next, viewport: { fromLine: 30, toLine: 50, activeLine: 42 } }
    expect(input(update(active))).not.toBe(input(update(active)))
    await vi.waitFor(() => {
      const selected = elements(update(active), (e) => e.attributes['aria-current'] === 'location')
      expect(selected[0]?.action?.input).toMatchObject({ ordinal: 41, line: 42 })
    })
  })

  it('reads only newly exposed title pages when scrolling in either direction', async () => {
    // Two titles fill each 64 KiB page. The initial 160 rows exceed the 24-page cache.
    const suffix = '\u0001'.repeat(4080)
    const fixture = Array.from({ length: 220 }, (_, i) => heading(`Row ${i} ${suffix}`, i + 1))
    const env = setup(fixture, fixture.length)
    render()
    await complete()
    await vi.waitFor(() => expect(rows(render())).toHaveLength(160))
    const { get } = env.stores[0]!
    const scroll = async (from: number, to: number) => {
      get.mockClear()
      render('doc', 1, undefined, { from, to })
      await vi.waitFor(() => {
        const list = elements(render(), (e) => e.attributes['data-virtual-list'] === 'outline')[0]!
        expect(list.attributes.class).toBe('plugin-virtual-list plugin-tree-retain-rows-v1')
        expect(list.attributes['data-virtual-start']).toBe(String(from))
        expect(list.attributes['data-virtual-end']).toBe(String(to))
      })
      const links = elements(render(), (e) => e.action?.command === 'outline.gotoHeading')
      expect(links.map((e) => e.text)).toEqual(fixture.slice(from, to).map((e) => e.label))
      expect(links.map((e) => (e.action!.input as { ordinal: number }).ordinal)).toEqual(
        Array.from({ length: to - from }, (_, i) => from + i),
      )
      return get.mock.calls.flatMap(([key]) => (key.startsWith('t-') ? [Number(key.slice(2))] : []))
    }
    expect(await scroll(20, 180)).toEqual(Array.from({ length: 10 }, (_, i) => 80 + i))
    expect(await scroll(0, 160)).toEqual(Array.from({ length: 10 }, (_, i) => i))
    expect(await scroll(50, 100)).toEqual([])
    expect(get).not.toHaveBeenCalled()
    const both = await scroll(40, 112)
    expect(both.some((page) => page >= 25 && page < 50)).toBe(false)
    expect(env.scan).toHaveBeenCalledTimes(1)
  })

  it('abandons the far edge of an expanding slice when a newer scroll arrives', async () => {
    const suffix = '\u0001'.repeat(4080)
    const fixture = Array.from({ length: 300 }, (_, i) => heading(`Row ${i} ${suffix}`, i + 1))
    const env = setup(fixture, fixture.length)
    render()
    await complete()
    render('doc', 1, undefined, { from: 80, to: 160 })
    await vi.waitFor(() => expect(rows(render())).toHaveLength(80))
    const store = env.stores[0]!
    store.get.mockClear()
    const pending = gate()
    store.get.mockImplementationOnce(async (key) => {
      await pending.promise
      return store.pages.get(key) ?? null
    })
    try {
      render('doc', 1, undefined, { from: 0, to: 240 })
      await vi.waitFor(() => expect(store.get).toHaveBeenCalled())
      const immediate = render('doc', 1, undefined, { from: 95, to: 115 })
      expect(rows(immediate)).toHaveLength(80)
    } finally {
      pending.resolve()
    }
    await vi.waitFor(() => expect(rows(render())).toHaveLength(20))
    const links = elements(render(), (e) => e.action?.command === 'outline.gotoHeading')
    expect(links.map((e) => e.text)).toEqual(fixture.slice(95, 115).map((e) => e.label))
    // Two escaped titles fit per page. Only the first batch of 16 old rows may
    // finish. The new range is wholly inside the previously committed slice.
    const keys = store.get.mock.calls.map(([key]) => key)
    expect(keys.some((key) => key.startsWith('t-') && Number(key.slice(2)) >= 8)).toBe(false)
    expect(links[0]!.action!.input).toMatchObject({ ordinal: 95, line: 96 })
  })

  it('recomputes overlapping rows and the active ancestor after folding', async () => {
    const fixture = Array.from({ length: 300 }, (_, i) =>
      heading(`Row ${i}`, i + 1, i % 2 === 0 ? 1 : 2),
    )
    setup(fixture, fixture.length)
    render('doc', 1, 46)
    await complete()
    render('doc', 1, 46, { from: 40, to: 140 })
    await vi.waitFor(() => expect(rows(render())).toHaveLength(100))
    expect(activeTitle(render())).toBe('Row 45')
    const toggle = elements(render(), (e) => e.attributes['aria-label'] === '折叠 Row 44')[0]!
    await plugin.commands['outline.toggleHeading']({}, toggle.action!.input)
    await vi.waitFor(() => expect(activeTitle(render())).toBe('Row 44'))
    const links = elements(render(), (e) => e.action?.command === 'outline.gotoHeading')
    expect(links[45]!.text).toBe('Row 46')
    expect(links[45]!.action!.input).toMatchObject({ ordinal: 46, line: 47 })
  })

  it('ignores delayed echoes of the last returned slice rather than oscillating between old and prepared ranges', async () => {
    const env = setup(
      Array.from({ length: 1000 }, (_, i) => heading(`Title ${i}`, i + 1)),
      1000,
    )
    render()
    await complete()
    render('doc', 1, 1000)
    await vi.waitFor(() => expect(activeTitle(render())).toBe('Title 999'))
    const old = elements(render(), (e) => e.attributes['data-virtual-list'] === 'outline')[0]!
      .attributes
    const oldRange = {
      from: Number(old['data-virtual-start']),
      to: Number(old['data-virtual-end']),
    }
    const before = env.requestUpdate.mock.calls.length
    render('doc', 1, undefined, { from: 300, to: 400 })
    await vi.waitFor(() => expect(env.requestUpdate.mock.calls.length).toBeGreaterThan(before))
    // The host echoes the slice it received synchronously, before async preparation.
    render('doc', 1, undefined, oldRange)
    const after = env.requestUpdate.mock.calls.length
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(env.requestUpdate.mock.calls.length).toBe(after)
    expect(
      elements(render(), (e) => e.attributes['data-virtual-list'] === 'outline')[0]!.attributes[
        'data-virtual-start'
      ],
    ).toBe('300')
    // A later real scroll back to that old range is still accepted.
    render('doc', 1, undefined, oldRange)
    await vi.waitFor(() =>
      expect(
        elements(render(), (e) => e.attributes['data-virtual-list'] === 'outline')[0]!.attributes[
          'data-virtual-start'
        ],
      ).toBe(String(oldRange.from)),
    )
  })

  it('stops following the old active heading immediately and keeps the newest scroll request during storage reads', async () => {
    const env = setup(
      Array.from({ length: 5000 }, (_, i) => heading(`Title ${i}`, i + 1)),
      5000,
    )
    render()
    await complete()
    render('doc', 1, 5000)
    await vi.waitFor(() => expect(activeTitle(render())).toBe('Title 4999'))
    const pending = gate(),
      started = gate()
    const store = env.stores[0]!
    store.get.mockImplementationOnce(async (key) => {
      started.resolve()
      await pending.promise
      return store.pages.get(key) ?? null
    })
    const immediate = render('doc', 1, undefined, { from: 1500, to: 1600 })
    expect(
      elements(immediate, (e) => e.attributes['data-virtual-list'] === 'outline')[0]!.attributes[
        'data-virtual-follow-active'
      ],
    ).toBe('false')
    await started.promise
    render('doc', 1, undefined, { from: 3500, to: 3600 })
    pending.resolve()
    await vi.waitFor(() => {
      const list = elements(render(), (e) => e.attributes['data-virtual-list'] === 'outline')[0]!
      expect(list.attributes['data-virtual-start']).toBe('3500')
      expect(list.attributes['data-virtual-end']).toBe('3600')
      expect(text(render())).toContain('Title 3500')
    })
    expect(env.scan).toHaveBeenCalledTimes(2)
  })

  it('ignores host slice echoes and settles without a render feedback loop', async () => {
    const env = setup([heading('Root', 1), heading('Child', 2, 2)], 2)
    render()
    await complete()
    await new Promise((resolve) => setTimeout(resolve, 30))
    const count = env.requestUpdate.mock.calls.length
    for (const userInitiated of [false, true]) {
      for (let i = 0; i < 5; i++) {
        plugin.renderers['outline-panel']({
          node: {
            phase: 'update',
            documentId: 'doc',
            documentVersion: 1,
            virtualViewport: { id: 'outline', fromIndex: 0, toIndex: 2, userInitiated },
          },
        })
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    }
    expect(env.requestUpdate.mock.calls.length).toBe(count)
    await plugin.commands['outline.collapseAll']()
    await vi.waitFor(() => expect(rows(render()).length).toBe(1))
    expect(env.scan).toHaveBeenCalledTimes(1)
  })
  it('indexes every contiguous range, preserves the full hierarchy and does not rescan when navigating', async () => {
    const fixture = [
      heading('Root', 1),
      ...[2, 3, 4, 5, 6].map((level) => heading(`H${level}`, level * 1800, level)),
      heading('Tail', 17000),
    ]
    const env = setup(fixture, 18000)
    render('doc', 1, 1)
    await complete()
    expect(env.scan.mock.calls.map(([request]) => [request.fromLine, request.toLine])).toEqual([
      [1, 4096],
      [4097, 8192],
      [8193, 12288],
      [12289, 16384],
      [16385, 20480],
    ])
    // Scan completion precedes the asynchronous refresh of the visible slice.
    // An earlier nonempty slice can still be returned while that refresh runs.
    await vi.waitFor(() =>
      expect(rows(render()).map((row) => row.attributes['aria-level'])).toEqual([
        '1',
        '2',
        '3',
        '4',
        '5',
        '6',
        '1',
      ]),
    )
    const tail = action(render(), 'outline.gotoHeading', 'Tail')
    await plugin.commands['outline.gotoHeading']({}, tail)
    expect(env.revealLocation).toHaveBeenCalledWith(
      { documentId: 'doc', version: 1, from: fixture.at(-1)!.from },
      { signal: expect.any(AbortSignal) },
    )
    render('doc', 1, 17000)
    await vi.waitFor(() => expect(activeTitle(render())).toBe('Tail'))
    render('doc', 1, 8000, undefined, 'source')
    await vi.waitFor(() => expect(activeTitle(render())).toBe('H4'))
    render('doc', 1, 1, undefined, 'live')
    await vi.waitFor(() => expect(activeTitle(render())).toBe('Root'))
    expect(env.scan).toHaveBeenCalledTimes(5)
  })

  it('folds subtrees across scan boundaries, highlights ancestors and restores a navigated child', async () => {
    setup(
      [
        heading('Root', 1),
        heading('Child', 5000, 2),
        heading('Grandchild', 10000, 6),
        heading('Sibling', 15000),
      ],
      16000,
    )
    render('doc', 1, 10000)
    await complete()
    // Scan completion can precede the final asynchronous visible-slice refresh.
    // Require the full expected slice before capturing actions from that slice.
    await vi.waitFor(() =>
      expect(
        elements(render(), (item) => item.action?.command === 'outline.gotoHeading').map(
          (item) => item.text,
        ),
      ).toEqual(['Root', 'Child', 'Grandchild', 'Sibling']),
    )
    const childAction = action(render(), 'outline.gotoHeading', 'Grandchild')
    const toggle = elements(
      render(),
      (item) =>
        item.action?.command === 'outline.toggleHeading' &&
        item.attributes['aria-label'] === '折叠 Root',
    )[0]!.action!.input
    await plugin.commands['outline.toggleHeading']({}, toggle)
    await vi.waitFor(() => expect(rows(render())).toHaveLength(2))
    expect(activeTitle(render())).toBe('Root')
    expect(text(render())).not.toContain('Grandchild')
    await plugin.commands['outline.gotoHeading']({}, childAction)
    await vi.waitFor(() => expect(rows(render())).toHaveLength(4))
    expect(activeTitle(render())).toBe('Grandchild')
    await plugin.commands['outline.collapseAll']()
    await vi.waitFor(() => expect(rows(render())).toHaveLength(2))
    await plugin.commands['outline.expandAll']()
    await vi.waitFor(() => expect(rows(render())).toHaveLength(4))
  })

  it('uses source identity for duplicate titles and rejects stale version actions immediately', async () => {
    const env = setup([heading('Duplicate', 1), heading('Duplicate', 3)], 5)
    render()
    await complete()
    const actions = elements(
      render(),
      (item) => item.action?.command === 'outline.gotoHeading',
    ).map((item) => item.action!.input)
    expect((actions[0] as { id: string }).id).not.toBe((actions[1] as { id: string }).id)
    render('doc', 2)
    await expect(plugin.commands['outline.gotoHeading']({}, actions[1])).rejects.toThrow('过期')
    await complete('doc', 2)
    expect(env.createTemporaryStore).toHaveBeenCalledTimes(2)
    await vi.waitFor(() => expect(env.stores[0]!.dispose).toHaveBeenCalledTimes(1))
  })

  it.each([
    { documentId: 'other', version: 1 },
    { documentId: 'doc', version: 2 },
  ])('rejects a range from a different document or version: %j', async (source) => {
    const foreign = scanResult(
      [heading('Foreign', 1)],
      1,
      {
        query: { kind: 'markdownHeadings' },
      },
      'complete',
      source,
    )
    setup([], 1, () => foreign)
    render()
    await vi.waitFor(() => expect(foreign.cancel).toHaveBeenCalled())
    expect(text(render())).not.toContain('Foreign')
    expect(rows(render())).toHaveLength(0)
  })

  it('discards old scans after quick document changes and disposes each temporary index', async () => {
    const pending = gate()
    const old = scanResult([heading('Old', 1)], 10, {
      query: { kind: 'markdownHeadings' },
      fromLine: 1,
      toLine: 4096,
    })
    const scan = vi.fn((request: SdkDocumentScanRequest): SdkDocumentScanner =>
      scan.mock.calls.length === 1
        ? {
            cancel: old.cancel,
            async *[Symbol.asyncIterator]() {
              await pending.promise
              yield* old
            },
          }
        : scanResult([heading('New', 1)], 10, request),
    )
    const env = setup([], 10, scan)
    render('old')
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(1))
    render('new')
    await complete('new')
    pending.resolve()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(text(render('new'))).not.toContain('Old')
    expect(text(render('new'))).toContain('New')
    await env.lifecycle.dispose()
    expect(env.stores.every((item) => item.dispose.mock.calls.length === 1)).toBe(true)
  })

  it('invalidates cached visible ancestors when a later range adds their first child', async () => {
    const pending = gate()
    setup([heading('Root', 1), heading('Child', 5000, 2)], 6000, (request) => {
      const result = scanResult([heading('Root', 1), heading('Child', 5000, 2)], 6000, request)
      if (request.fromLine === 1) return result
      return {
        cancel: async () => pending.resolve(),
        async *[Symbol.asyncIterator]() {
          await pending.promise
          yield* result
        },
      }
    })
    render()
    await vi.waitFor(() => expect(rows(render())).toHaveLength(1))
    expect(elements(render(), (x) => x.attributes['aria-label'] === '折叠 Root')).toHaveLength(0)
    pending.resolve()
    await complete()
    await vi.waitFor(() =>
      expect(elements(render(), (x) => x.attributes['aria-label'] === '折叠 Root')).toHaveLength(1),
    )
    await plugin.commands['outline.collapseAll']()
    await vi.waitFor(() => expect(rows(render())).toHaveLength(1))
    await plugin.commands['outline.expandAll']()
    await vi.waitFor(() => expect(rows(render())).toHaveLength(2))
  })
  it('shows a partial index honestly, supports cancellation/retry and does not reuse cancelled identities', async () => {
    const pending = gate()
    let first = true
    const env = setup([heading('First', 1), heading('Last', 9000)], 10000, (request) => {
      if (request.fromLine === 4097 && first) {
        first = false
        return {
          cancel: vi.fn(async () => pending.resolve()),
          async *[Symbol.asyncIterator]() {
            await pending.promise
            // The public scanner can stop iteration silently after explicit cancel.
            return
          },
        }
      }
      return scanResult([heading('First', 1), heading('Last', 9000)], 10000, request)
    })
    render()
    await vi.waitFor(() => expect(rows(render())).toHaveLength(1))
    expect(text(render())).toContain('全文索引尚未完成')
    const stale = action(render(), 'outline.gotoHeading', 'First')
    await plugin.commands['outline.cancel']()
    expect(text(render())).toContain('扫描已取消')
    await plugin.commands['outline.retry']()
    await expect(plugin.commands['outline.gotoHeading']({}, stale)).rejects.toThrow('过期')
    await complete()
    await vi.waitFor(() => expect(text(render())).toContain('Last'))
    expect(env.createTemporaryStore).toHaveBeenCalledTimes(2)
  })

  it('supports empty documents and reports storage capability or quota failures explicitly', async () => {
    const env = setup([], 1)
    render()
    await vi.waitFor(() => expect(text(render())).toContain('文档无标题'))
    expect(text(render())).toContain('全文索引完成 · 0 个标题')
    await env.lifecycle.dispose()
    plugin.activate({
      pluginId: 'outline',
      permissions: [],
      host: {
        document: {
          scan: () => scanResult([], 1, { query: { kind: 'markdownHeadings' } }),
          readWindow: unexpectedHostCall,
          invalidatePresentation: unexpectedHostCall,
        },
      },
    })
    render()
    await vi.waitFor(() => expect(text(render())).toContain('宿主不支持'))
  })

  it('does not silently complete after invalidated, truncated or interrupted scans', async () => {
    for (const reason of ['invalidated', 'truncated', 'interrupted'] as const) {
      setup([], 10, (request) =>
        reason === 'interrupted'
          ? { cancel: async () => {}, async *[Symbol.asyncIterator]() {} }
          : scanResult([heading('Partial', 1)], 10, request, reason),
      )
      render()
      await vi.waitFor(() => expect(text(render())).toMatch(/文档已变化|大纲加载失败/))
      expect(text(render())).not.toContain('全文索引完成')
      if (reason === 'invalidated') {
        await vi.waitFor(() => expect(rows(render())).toHaveLength(1))
        await expect(
          plugin.commands['outline.gotoHeading'](
            {},
            action(render(), 'outline.gotoHeading', 'Partial'),
          ),
        ).rejects.toThrow('过期')
      }
      await plugin.deactivate()
    }
  })

  it('accepts Setext headings starting before the next range and deduplicates overlap by source offset', async () => {
    const env = setup([], 8200, (request) => {
      const base = scanResult([], 8200, request)
      return {
        cancel: base.cancel,
        async *[Symbol.asyncIterator]() {
          const items =
            request.fromLine === 1
              ? [heading('ATX', 1)]
              : request.fromLine === 4097
                ? [heading('ATX', 1), heading('Setext at boundary', 4096, 2)]
                : []
          yield {
            scanId: 's',
            documentId: 'doc',
            version: 1,
            type: 'batch',
            scannedLineCount: Math.min(4096, 8200 - (request.fromLine ?? 1) + 1),
            totalLineCount: 8200,
            resultCount: items.length,
            items,
          } satisfies SdkDocumentScanEvent
          yield* base
        },
      }
    })
    render()
    await complete()
    await vi.waitFor(() => {
      expect(rows(render())).toHaveLength(2)
      expect(text(render())).toContain('Setext at boundary')
    })
    expect(env.scan).toHaveBeenCalledTimes(3)
  })

  it('keeps every indexed title available beyond 16384 lines while rendering no more than 500 rows', async () => {
    const fixture = Array.from({ length: 18000 }, (_, index) =>
      heading(`Title ${index}`, index + 1),
    )
    const env = setup(fixture, 18000)
    render()
    await complete()
    expect(text(render())).toContain('全文索引完成 · 18000 个标题')
    render('doc', 1, undefined, { from: 17400, to: 18000 })
    await vi.waitFor(
      () =>
        expect(text(render('doc', 1, undefined, { from: 17400, to: 18000 }))).toContain(
          'Title 17400',
        ),
      { timeout: 10000 },
    )
    expect(rows(render())).toHaveLength(500)
    render('doc', 1, 18000)
    await vi.waitFor(() => expect(activeTitle(render())).toBe('Title 17999'), { timeout: 10000 })
    render('doc', 1, 1)
    await vi.waitFor(() => expect(activeTitle(render())).toBe('Title 0'), { timeout: 10000 })
    expect(env.scan).toHaveBeenCalledTimes(5)
    expect(env.stores[0]!.pages.size).toBeGreaterThan(0)
    expect(env.stores[0]!.pages.size).toBeLessThan(1000)
    const readsBefore = env.stores[0]!.get.mock.calls.length
    render('doc', 1, 9000)
    await vi.waitFor(() => expect(activeTitle(render())).toBe('Title 8999'), { timeout: 10000 })
    expect(env.stores[0]!.get.mock.calls.length).toBeGreaterThan(readsBefore)
  }, 20000)

  it('bounds persisted pages for worst-case escaped labels while preserving folds', async () => {
    const long = '\u0001'.repeat(4096)
    const fixture = Array.from({ length: 300 }, (_, index) =>
      heading(index === 0 ? 'Root' : long, index + 1, index === 0 ? 1 : 2),
    )
    const env = setup(fixture, 300)
    render()
    await complete()
    expect(env.stores[0]!.maximumValueBytes()).toBeLessThanOrEqual(64 * 1024)
    await plugin.commands['outline.collapseAll']()
    await vi.waitFor(() => expect(rows(render())).toHaveLength(1))
    await plugin.commands['outline.expandAll']()
    await vi.waitFor(() => expect(rows(render()).length).toBeGreaterThan(1))
    expect(text(render())).toContain('300 个标题')
  }, 15000)

  it('does not accept a delayed old-document navigation as current selection', async () => {
    const env = setup([heading('First', 1), heading('Second', 5)], 10)
    const pending = gate()
    env.revealLocation.mockImplementation(async () => pending.promise)
    render()
    await complete()
    const command = plugin.commands['outline.gotoHeading'](
      {},
      action(render(), 'outline.gotoHeading', 'Second'),
    )
    await vi.waitFor(() => expect(env.revealLocation).toHaveBeenCalledTimes(1))
    render('new', 1, 1)
    const signal = env.revealLocation.mock.calls[0]![1]?.signal
    pending.resolve()
    await expect(command).rejects.toThrow('过期')
    expect(signal?.aborted).toBe(true)
    await complete('new')
    expect(activeTitle(render('new'))).toBe('First')
  })
})

it('reports a temporary-index quota failure without presenting a complete or silently empty outline', async () => {
  const env = setup([heading('Retained source title', 1)], 10)
  const failing = storage()
  failing.store.setMany = async () => {
    throw new Error('Temporary index quota exceeded')
  }
  env.createTemporaryStore.mockResolvedValueOnce(failing.store)
  render()
  await vi.waitFor(() => expect(text(render())).toContain('Temporary index quota exceeded'))
  expect(text(render())).not.toContain('全文索引完成')
  expect(text(render())).not.toContain('文档无标题')
  await env.lifecycle.dispose()
  expect(failing.dispose).toHaveBeenCalledTimes(1)
})

it('disposes delayed storage creation on disable without scheduling stale updates', async () => {
  const env = setup([heading('Old', 1)], 10)
  const pending = gate()
  const delayed = storage()
  env.createTemporaryStore.mockImplementationOnce(async () => {
    await pending.promise
    return delayed.store
  })
  render()
  await vi.waitFor(() => expect(env.createTemporaryStore).toHaveBeenCalledTimes(1))
  const disposed = plugin.deactivate()
  const calls = env.requestUpdate.mock.calls.length
  pending.resolve()
  await disposed
  await vi.waitFor(() => expect(delayed.dispose).toHaveBeenCalledTimes(1))
  expect(env.requestUpdate).toHaveBeenCalledTimes(calls)
  expect(env.scan).not.toHaveBeenCalled()
})

it('does not highlight a guessed current heading before the active line has been scanned', async () => {
  const pending = gate()
  setup([heading('First', 1), heading('Current', 9000)], 10000, (request) => {
    const scanner = scanResult([heading('First', 1), heading('Current', 9000)], 10000, request)
    return request.fromLine === 4097
      ? {
          cancel: async () => pending.resolve(),
          async *[Symbol.asyncIterator]() {
            await pending.promise
            yield* scanner
          },
        }
      : scanner
  })
  render('doc', 1, 9000)
  await vi.waitFor(() => expect(rows(render())).toHaveLength(1))
  expect(activeTitle(render())).toBeUndefined()
  pending.resolve()
  await complete()
  await vi.waitFor(() => expect(activeTitle(render())).toBe('Current'))
})

it('debounces rapid edits/undo-redo and waits for old temporary-store disposal before indexing the newest version', async () => {
  const env = setup([heading('Latest title', 1)], 10)
  let activeStores = 0
  let maximumStores = 0
  const closeGate = gate()
  const first = storage()
  first.store.dispose = async () => {
    await closeGate.promise
    activeStores -= 1
  }
  env.createTemporaryStore.mockImplementation(async () => {
    activeStores += 1
    maximumStores = Math.max(maximumStores, activeStores)
    if (env.createTemporaryStore.mock.calls.length === 1) return first.store
    const next = storage()
    const dispose = next.store.dispose
    next.store.dispose = async () => {
      await dispose()
      activeStores -= 1
    }
    return next.store
  })
  render('doc', 1)
  await complete()
  const stale = action(render(), 'outline.gotoHeading', 'Latest title')
  for (const version of [2, 3, 4, 3, 4, 5, 6, 7, 8, 9]) render('doc', version)
  await expect(plugin.commands['outline.gotoHeading']({}, stale)).rejects.toThrow('过期')
  // Even after the debounce expires, the newer store cannot overtake old asynchronous cleanup.
  await new Promise((resolve) => setTimeout(resolve, 160))
  expect(env.createTemporaryStore).toHaveBeenCalledTimes(1)
  closeGate.resolve()
  await complete('doc', 9)
  expect(env.createTemporaryStore).toHaveBeenCalledTimes(2)
  expect(maximumStores).toBe(1)
  expect(env.scan).toHaveBeenCalledTimes(2)
  await env.lifecycle.dispose()
  expect(activeStores).toBe(0)
})

it('cancels a debounced startup before allocating a store and can retry normally', async () => {
  const env = setup([heading('Restarted', 1)], 1)
  render()
  await plugin.commands['outline.cancel']()
  await new Promise((resolve) => setTimeout(resolve, 150))
  expect(env.createTemporaryStore).not.toHaveBeenCalled()
  expect(text(render())).toContain('扫描已取消')
  await plugin.commands['outline.retry']()
  await complete()
  expect(env.createTemporaryStore).toHaveBeenCalledTimes(1)
})

it('reports failed sparse fold writes rather than claiming the folded tree is complete', async () => {
  const env = setup([heading('Root', 1), heading('Child', 2, 2)], 3)
  render()
  await complete()
  env.stores[0]!.store.setMany = async () => {
    throw new Error('fold write quota exceeded')
  }
  await expect(
    plugin.commands['outline.toggleHeading']({}, action(render(), 'outline.toggleHeading')),
  ).rejects.toThrow('fold write quota exceeded')
  expect(text(render())).toContain('折叠视图更新失败')
  expect(text(render())).not.toContain('全文索引完成')
})

describe('bounded scan progress refreshes', () => {
  afterEach(async () => {
    await plugin.deactivate()
    vi.useRealTimers()
  })

  function controlledScan() {
    const queued: SdkDocumentScanEvent[] = []
    let waiting: ((result: IteratorResult<SdkDocumentScanEvent>) => void) | undefined
    let closed = false
    let scanned = 0
    let resultCount = 0
    const cancel = vi.fn(async () => {
      closed = true
      queued.length = 0
      waiting?.({ done: true, value: undefined })
      waiting = undefined
    })
    const scanner: SdkDocumentScanner = {
      cancel,
      [Symbol.asyncIterator]() {
        return {
          next: () => {
            const event = queued.shift()
            if (event) return Promise.resolve({ done: false as const, value: event })
            if (closed) return Promise.resolve({ done: true as const, value: undefined })
            return new Promise<IteratorResult<SdkDocumentScanEvent>>((resolve) => {
              waiting = resolve
            })
          },
          return: async () => {
            await cancel()
            return { done: true, value: undefined }
          },
        }
      },
    }
    function emit(
      items?: readonly SdkDocumentScanHeading[],
      reason?: 'complete' | 'invalidated' | 'truncated',
    ) {
      scanned = reason ? 1000 : Math.max(scanned + 1, ...(items?.map((item) => item.line) ?? []))
      resultCount += items?.length ?? 0
      const common = {
        scanId: 'controlled-progress',
        documentId: 'doc',
        version: 1,
        scannedLineCount: scanned,
        totalLineCount: 1000,
        resultCount,
      }
      const event: SdkDocumentScanEvent = reason
        ? { ...common, type: 'done', reason, complete: reason === 'complete' }
        : items
          ? { ...common, type: 'batch', items }
          : { ...common, type: 'progress' }
      if (waiting) {
        const resolve = waiting
        waiting = undefined
        resolve({ done: false, value: event })
      } else queued.push(event)
    }
    return { scanner, emit, cancel }
  }

  async function startProgressScan() {
    vi.useFakeTimers()
    const controlled = controlledScan()
    const env = setup([], 1000, () => controlled.scanner)
    render()
    await vi.advanceTimersByTimeAsync(121)
    expect(env.scan).toHaveBeenCalledTimes(1)
    controlled.emit([heading('Root', 1), heading('Child', 2, 2)])
    await vi.advanceTimersByTimeAsync(1)
    expect(rows(render())).toHaveLength(2)
    expect(env.requestUpdate).toHaveBeenCalledTimes(1)
    return { controlled, env }
  }

  it('coalesces sustained batches in a fixed progress window without postponing the deadline or losing headings', async () => {
    const { controlled, env } = await startProgressScan()
    const first = env.requestUpdate.mock.calls.length
    for (let index = 0; index < 19; index++) {
      controlled.emit([heading(`Later ${index}`, index + 3)])
      await vi.advanceTimersByTimeAsync(5)
    }
    // Each event crosses a distinct simulated timer turn; the former zero-delay scheduler
    // publishes every one. A trailing debounce would incorrectly keep deferring.
    expect(env.requestUpdate).toHaveBeenCalledTimes(first)
    await vi.advanceTimersByTimeAsync(10)
    expect(env.requestUpdate).toHaveBeenCalledTimes(first + 1)
    expect(rows(render())).toHaveLength(21)
    expect(text(render())).toContain('全文索引尚未完成')
    controlled.emit(undefined, 'complete')
    await vi.advanceTimersByTimeAsync(2)
    expect(text(render())).toContain('全文索引完成 · 21 个标题')
    expect(rows(render()).map((row) => row.attributes['aria-level'])).toEqual([
      '1',
      '2',
      ...Array.from({ length: 19 }, () => '1'),
    ])
  })

  it('publishes the first heading immediately even when an earlier empty progress event is deferred', async () => {
    vi.useFakeTimers()
    const controlled = controlledScan()
    const env = setup([], 1000, () => controlled.scanner)
    render()
    await vi.advanceTimersByTimeAsync(121)
    controlled.emit()
    await vi.advanceTimersByTimeAsync(10)
    expect(env.requestUpdate).not.toHaveBeenCalled()
    controlled.emit([heading('First visible', 20)])
    await vi.advanceTimersByTimeAsync(2)
    expect(env.requestUpdate).toHaveBeenCalledTimes(1)
    expect(text(render())).toContain('First visible')
  })

  it('lets completion preempt a deferred progress refresh and leaves no late duplicate', async () => {
    const { controlled, env } = await startProgressScan()
    const first = env.requestUpdate.mock.calls.length
    controlled.emit([heading('Tail', 100)])
    await vi.advanceTimersByTimeAsync(10)
    expect(env.requestUpdate).toHaveBeenCalledTimes(first)
    controlled.emit(undefined, 'complete')
    await vi.advanceTimersByTimeAsync(2)
    expect(env.requestUpdate).toHaveBeenCalledTimes(first + 1)
    expect(text(render())).toContain('全文索引完成 · 3 个标题')
    expect(text(render())).toContain('Tail')
    await vi.advanceTimersByTimeAsync(200)
    expect(env.requestUpdate).toHaveBeenCalledTimes(first + 1)
  })

  it.each(['cancel', 'invalidated', 'truncated'] as const)(
    'publishes %s immediately and cancels its pending progress notification',
    async (reason) => {
      const { controlled, env } = await startProgressScan()
      const first = env.requestUpdate.mock.calls.length
      controlled.emit()
      await vi.advanceTimersByTimeAsync(10)
      expect(env.requestUpdate).toHaveBeenCalledTimes(first)
      if (reason === 'cancel') await plugin.commands['outline.cancel']()
      else controlled.emit(undefined, reason)
      await vi.advanceTimersByTimeAsync(2)
      expect(env.requestUpdate).toHaveBeenCalledTimes(first + 1)
      expect(text(render())).toContain(
        reason === 'cancel'
          ? '扫描已取消'
          : reason === 'invalidated'
            ? '文档已变化'
            : '大纲加载失败',
      )
      await vi.advanceTimersByTimeAsync(200)
      expect(env.requestUpdate).toHaveBeenCalledTimes(first + 1)
    },
  )

  it('keeps user active-heading navigation and fold feedback immediate during scanning', async () => {
    const { controlled, env } = await startProgressScan()
    let published = env.requestUpdate.mock.calls.length
    controlled.emit()
    await vi.advanceTimersByTimeAsync(10)
    expect(env.requestUpdate).toHaveBeenCalledTimes(published)
    render('doc', 1, 2)
    await vi.advanceTimersByTimeAsync(2)
    expect(env.requestUpdate).toHaveBeenCalledTimes(++published)
    expect(activeTitle(render())).toBe('Child')
    controlled.emit()
    await vi.advanceTimersByTimeAsync(10)
    expect(env.requestUpdate).toHaveBeenCalledTimes(published)
    await plugin.commands['outline.collapseAll']()
    await vi.advanceTimersByTimeAsync(2)
    expect(env.requestUpdate).toHaveBeenCalledTimes(++published)
    expect(rows(render())).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(200)
    expect(env.requestUpdate).toHaveBeenCalledTimes(published)
  })

  it('never reuses an incomplete root list after the scan appends another subtree', async () => {
    const { controlled } = await startProgressScan()
    await plugin.commands['outline.collapseAll']()
    await vi.advanceTimersByTimeAsync(2)
    expect(rows(render())).toHaveLength(1)
    controlled.emit([heading('Other', 50), heading('Other child', 57, 2)])
    controlled.emit(undefined, 'complete')
    await vi.advanceTimersByTimeAsync(2)
    expect(rows(render())).toHaveLength(2)
    await plugin.commands['outline.expandAll']()
    await vi.advanceTimersByTimeAsync(2)
    expect(rows(render())).toHaveLength(4)
    await plugin.commands['outline.collapseAll']()
    await vi.advanceTimersByTimeAsync(2)
    expect(
      elements(render(), (e) => e.action?.command === 'outline.gotoHeading').map((e) => e.text),
    ).toEqual(['Root', 'Other'])
  })

  it('lets an explicit scroll request preempt pending progress without discarding the requested slice', async () => {
    const { controlled, env } = await startProgressScan()
    const first = env.requestUpdate.mock.calls.length
    controlled.emit(
      Array.from({ length: 200 }, (_, index) => heading(`Scroll ${index}`, index + 3)),
    )
    await vi.advanceTimersByTimeAsync(10)
    expect(env.requestUpdate).toHaveBeenCalledTimes(first)
    render('doc', 1, undefined, { from: 170, to: 190 })
    await vi.advanceTimersByTimeAsync(2)
    expect(env.requestUpdate).toHaveBeenCalledTimes(first + 1)
    const list = elements(
      render(),
      (item) => item.attributes['data-virtual-list'] === 'outline',
    )[0]!
    expect(list.attributes['data-virtual-start']).toBe('170')
    expect(list.attributes['data-virtual-end']).toBe('190')
    expect(rows(render())).toHaveLength(20)
    await vi.advanceTimersByTimeAsync(200)
    expect(env.requestUpdate).toHaveBeenCalledTimes(first + 1)
  })

  it.each(['new-version', 'new-document', 'dispose'] as const)(
    'drops a deferred progress timer on %s without publishing old-session rows',
    async (operation) => {
      const { controlled, env } = await startProgressScan()
      const first = env.requestUpdate.mock.calls.length
      controlled.emit()
      await vi.advanceTimersByTimeAsync(10)
      expect(env.requestUpdate).toHaveBeenCalledTimes(first)
      if (operation === 'dispose') await env.lifecycle.dispose()
      else {
        env.scan.mockImplementation((request) =>
          scanResult([heading('Replacement', 1)], 1, request),
        )
        render(operation === 'new-document' ? 'new' : 'doc', operation === 'new-version' ? 2 : 1)
      }
      // Old progress deadline passes before the replacement's 120 ms startup.
      await vi.advanceTimersByTimeAsync(100)
      expect(env.requestUpdate).toHaveBeenCalledTimes(first)
      expect(controlled.cancel).toHaveBeenCalled()
      if (operation !== 'dispose') {
        await vi.advanceTimersByTimeAsync(30)
        const output = render(
          operation === 'new-document' ? 'new' : 'doc',
          operation === 'new-version' ? 2 : 1,
        )
        expect(text(output)).toContain('Replacement')
        expect(text(output)).not.toContain('Child')
        expect(text(output)).toContain('全文索引完成')
      }
    },
  )
})

describe('published outline navigation', () => {
  function sidebar(phase: 'focus' | 'blur' | 'update', activeLine: number) {
    return plugin.renderers['outline-panel']({
      nodeType: 'ui:sidebar-panel',
      node: {
        phase,
        visible: true,
        documentId: 'doc',
        documentVersion: 1,
        selectionRevision: 4,
        viewMode: 'live',
        viewport: { activeLine, fromLine: activeLine, toLine: activeLine },
      },
    })
  }

  function windowOf(output: unknown) {
    return elements(output, (e) => e.attributes['data-virtual-list'] === 'outline')[0]!.attributes
  }

  it('keeps focus notifications from consuming a confirmed location or requesting it twice', async () => {
    const env = setup([heading('A', 1), heading('B', 5, 2), heading('C', 8)], 10)
    render()
    await complete()
    const first = sidebar('update', 1)
    const revision = Number(windowOf(first)['data-virtual-revision'])
    const target = action(first, 'outline.gotoHeading', 'B')
    const release = gate()
    const started = gate()
    env.revealLocation.mockImplementation(async () => {
      started.resolve()
      await release.promise
    })
    env.requestUpdate.mockClear()
    expect(sidebar('focus', 1)).toBe('')
    const click = plugin.commands['outline.gotoHeading']({}, target)
    await started.promise
    try {
      expect(sidebar('blur', 5)).toBe('')
      expect(activeTitle(sidebar('update', 5))).toBe('A')
      expect(env.requestUpdate).not.toHaveBeenCalled()
    } finally {
      release.resolve()
    }
    await click
    expect(env.revealLocation).toHaveBeenCalledWith(
      { documentId: 'doc', version: 1, from: 500 },
      { signal: expect.any(AbortSignal) },
    )
    expect(sidebar('blur', 5)).toBe('')
    const next = sidebar('update', 5)
    expect(activeTitle(next)).toBe('B')
    expect(windowOf(next)).toMatchObject({
      'data-virtual-active': '1',
      'data-virtual-follow-active': 'true',
      'data-virtual-revision': String(revision + 1),
      'data-virtual-start': '0',
      'data-virtual-end': '3',
    })
    expect(windowOf(sidebar('update', 5))['data-virtual-follow-active']).toBe('false')
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(env.requestUpdate).toHaveBeenCalledTimes(1)
  })

  it('uses published identity and coordinates only after a successful reveal', async () => {
    const env = setup([heading('Same', 1, 1, 0), heading('Same', 5, 2, 50)], 9)
    render()
    await complete()
    const initial = sidebar('update', 1)
    const input = elements(initial, (e) => e.action?.command === 'outline.gotoHeading')[1]!
      .action!.input as Record<string, unknown>
    await expect(
      plugin.commands['outline.gotoHeading']({}, { ...input, id: '1:0' }),
    ).rejects.toThrow('过期')
    expect(env.revealLocation).not.toHaveBeenCalled()
    env.revealLocation.mockRejectedValueOnce(new Error('blocked'))
    await expect(plugin.commands['outline.gotoHeading']({}, input)).rejects.toThrow('blocked')
    expect(windowOf(sidebar('update', 1))['data-virtual-active']).toBe('0')
    await plugin.commands['outline.gotoHeading']({}, { ...input, line: 1, from: 0 })
    expect(env.revealLocation).toHaveBeenLastCalledWith(
      { documentId: 'doc', version: 1, from: 50 },
      { signal: expect.any(AbortSignal) },
    )
    expect(windowOf(sidebar('update', 5))['data-virtual-active']).toBe('1')
  })

  it('still recenters a visible target when following it needs a different window', async () => {
    setup(
      Array.from({ length: 300 }, (_, i) => heading('Title ' + i, i + 1)),
      300,
    )
    render()
    await complete()
    const target = action(render(), 'outline.gotoHeading', 'Title 135')
    await plugin.commands['outline.gotoHeading']({}, target)
    await vi.waitFor(() => {
      const current = render()
      expect(activeTitle(current)).toBe('Title 135')
      expect(windowOf(current)).toMatchObject({
        'data-virtual-active': '135',
        'data-virtual-start': '55',
        'data-virtual-end': '215',
      })
    })
  })
})
