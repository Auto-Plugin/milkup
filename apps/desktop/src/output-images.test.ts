import { imageResponse } from './test/image-response'
import { MemoryDocumentSource } from '@milkup/core'
import { describe, expect, it, vi } from 'vitest'
import { LargeDocumentSource } from './large-document-source'
import { createDesktopLargeTextFileService } from './large-file-service'
import { createDesktopOutputService } from './output-service'

const image = (mimeType = 'image/png') => imageResponse({ mimeType })
const request = { scope: 'document', resources: 'embed', format: 'html' } as const

function fixture(
  text: string,
  options: {
    allowRemoteImage?: (url: string) => boolean
    resolve?: (url: string) => unknown
    windowed?: 'valid' | 'changed' | 'malformed'
  } = {},
) {
  const initial = { documentId: 'doc', version: 3 }
  const bytes = new TextEncoder().encode(text)
  const source = options.windowed
    ? new LargeDocumentSource({
        ...initial,
        path: '/notes/doc.md',
        lineCount: 1,
        sizeBytes: bytes.length,
        utf16Length: text.length,
        service: createDesktopLargeTextFileService({
          invoke: async (command, args) => {
            expect(command).toBe('read_large_text_file_line_window')
            expect(args).toMatchObject({ maxTextLength: 131072 })
            throw 'Line window exceeds text budget'
          },
        }),
      })
    : new MemoryDocumentSource({ ...initial, text })
  const reads: { command: string; args: Record<string, unknown> }[] = []
  let html = ''
  const invoke = vi.fn(async (command: string, args: Record<string, unknown>) => {
    switch (command) {
      case 'resources_read_document_chunk': {
        expect(args).toMatchObject({ documentId: 'doc', expectedVersion: 3 })
        const from = Number(args.fromByte)
        const end = Math.min(from + 65536, bytes.length)
        if (options.windowed === 'changed' && source instanceof LargeDocumentSource)
          source.applyNativeSnapshot({
            ...source.snapshot(),
            version: 4,
            sizeBytes: bytes.length,
            utf16Length: text.length,
          })
        return {
          nextByte: options.windowed === 'malformed' ? from : end,
          totalBytes: bytes.length,
          text: new TextDecoder('utf-8', { fatal: true }).decode(bytes.slice(from, end)),
        }
      }
      case 'resources_resolve_image':
      case 'resources_fetch_image':
        reads.push({ command, args })
        return options.resolve ? options.resolve(String(args.relativeUrl ?? args.url)) : image()
      case 'output_prepare':
      case 'output_choose_target':
        return { id: 'job', name: 'notes' }
      case 'output_write_html':
      case 'output_write_pdf':
      case 'output_print':
        html = String(args.html)
        return { name: 'notes', bytes: html.length, status: 'printed' }
      case 'output_abort':
        return true
      default:
        throw new Error(command)
    }
  })
  const { adapter } = createDesktopOutputService({
    current: () => ({
      source,
      identity: source,
      selection: { anchor: 0, head: text.length },
      title: 'notes',
      readLengthUtf16: async () => text.length,
      saveLocationGeneration: 0,
    }),
    ...(options.allowRemoteImage ? { allowRemoteImage: options.allowRemoteImage } : {}),
    invoke,
    renderers: () => [],
    render: async () => ({ fragments: [], complete: true }),
  }).adapterForPlugin('test')
  async function output(format: 'html' | 'pdf' | 'print' = 'html') {
    const snapshot = await adapter.capture({ ...request, format })
    if (format === 'print') await adapter.print(snapshot.id)
    else {
      const target = await adapter.chooseTarget({ snapshotId: snapshot.id })
      if (target.status !== 'ready') throw new Error('Cancelled output')
      await adapter.write(target.id)
    }
    return { html, snapshot }
  }
  return { output, adapter, reads, invoke }
}

describe('desktop image output through the native resource boundary', () => {
  it.each(['html', 'pdf', 'print'] as const)(
    'embeds offline images in the %s snapshot',
    async (format) => {
      const paths = [
        'one.png',
        './图/子目录/b (2).jpeg',
        'file:///D:/approved/c.webp',
        'data:image/gif;base64,AQID',
        'sub/d.bmp',
      ]
      const types = ['png', 'jpeg', 'webp', 'gif', 'bmp']
      const text =
        paths.map((path) => `![图](<${path}> "标题")`).join('\n\n') +
        '\n\n[![封面](one.png)](https://example.invalid/ "链接")'
      const f = fixture(text, { resolve: (url) => image('image/' + types[paths.indexOf(url)]) })
      const { html, snapshot } = await f.output(format)
      expect(snapshot.warnings).toEqual([])
      expect(f.reads).toEqual(
        paths.map((relativeUrl) => ({
          command: 'resources_resolve_image',
          args: { documentId: 'doc', relativeUrl },
        })),
      )
      expect(html.match(/<img /g)).toHaveLength(6)
      for (const type of types)
        expect(html).toContain(`src="data:image/${type};base64,AQID" alt="图" title="标题"`)
      expect(html).toContain('title="链接"><img src="data:image/png;base64,AQID" alt="封面"></a>')
      expect(html).not.toContain('file:///')
      expect(JSON.stringify(snapshot)).not.toContain('base64')
    },
  )

  it('only invokes the host for explicitly approved HTTPS URLs, once per URL', async () => {
    const allowed = 'https://approved.invalid/image?q=1'
    const urls = [
      allowed,
      allowed,
      'https://denied.invalid/image',
      'http://approved.invalid/image',
      '//outside/image',
      'file://outside/image',
      'https://user@approved.invalid/image',
      'data:text/html;base64,AA==',
      'blob:x',
    ]
    const f = fixture(urls.map((url) => '![图](' + url + ')').join('\n\n'), {
      allowRemoteImage: (url) => url === allowed,
    })
    const { html } = await f.output()
    expect(f.reads).toEqual([{ command: 'resources_fetch_image', args: { url: allowed } }])
    expect(html.match(/<img /g)).toHaveLength(2)
    expect(html).not.toContain('src="https:')
  })
  it('embeds the native PNG rasterization of SVG without forwarding vector bytes to output', async () => {
    const url =
      'data:image/svg+xml;base64,' +
      btoa('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>')
    const f = fixture(`![矢量图](${url})\n\n![本地图](drawing.svg)`)
    const { html, snapshot } = await f.output()
    expect(f.reads).toEqual(
      [url, 'drawing.svg'].map((relativeUrl) => ({
        command: 'resources_resolve_image',
        args: { documentId: 'doc', relativeUrl },
      })),
    )
    expect(snapshot.warnings).toEqual([])
    expect(html.match(/<img src="data:image\/png;base64,AQID"/g)).toHaveLength(2)
    expect(html).not.toContain('image/svg+xml')
  })
  it('rechecks remote approval after fetching and never resolves omitted images', async () => {
    let allowed = true
    const f = fixture('![图](https://approved.invalid/image)', {
      allowRemoteImage: () => allowed,
      resolve: () => {
        allowed = false
        return image()
      },
    })
    await f.adapter.capture({ ...request, resources: 'omit' })
    expect(f.reads).toEqual([])
    const { html, snapshot } = await f.output()
    expect(f.reads).toHaveLength(1)
    expect(html).not.toContain('<img ')
    expect(snapshot.warnings[0]?.code).toBe('image-unavailable')
  })
  it('rejects malformed host image metadata and payloads before embedding', async () => {
    const invalid = [
      imageResponse({ width: 16385 }),
      imageResponse({ width: 8000, height: 6000 }),
      image('image/svg+xml'),
      image().slice(0, -1),
      { data: [1, 2, 3], width: 1, height: 1, mimeType: 'image/png' },
    ]
    const f = fixture(invalid.map((_, i) => `![](${i}.png)`).join('\n'), {
      resolve: (url) => invalid[Number.parseInt(url, 10)],
    })
    const { html, snapshot } = await f.output()
    expect(f.reads).toHaveLength(invalid.length)
    expect(html).not.toContain('<img ')
    expect(snapshot.warnings[0]?.code).toBe('image-unavailable')
  })
  it('counts repeated Base64 bytes before scheduling another resource or output job', async () => {
    const f = fixture('![](a.png) '.repeat(24) + '![](b.png)', {
      resolve: () => imageResponse({ data: new Uint8Array(1024 * 1024) }),
    })
    await expect(f.output()).rejects.toMatchObject({ code: 'too-large' })
    expect(f.reads).toHaveLength(1)
    expect(f.invoke).toHaveBeenCalledTimes(1)
  })
  it.each([false, true])(
    'preserves a long inline data URL with bounded native reads (windowed=%s)',
    async (windowed) => {
      const binary = 'x'.repeat(100 * 1024 + 1)
      const url = 'data:image/png;base64,' + btoa(binary)
      const text = `![图😀](${url})`
      const f = fixture(text, {
        ...(windowed ? { windowed: 'valid' } : {}),
        resolve: () => imageResponse({ data: new Uint8Array(binary.length).fill(120) }),
      })
      const { html, snapshot } = await f.output()
      expect(html).toContain(`<img src="${url}" alt="图😀">`)
      expect(snapshot.to).toBe(text.length)
      expect(
        f.invoke.mock.calls.filter(([cmd]) => cmd === 'resources_read_document_chunk'),
      ).toHaveLength(windowed ? 3 : 0)
    },
  )
  it.each([
    ['changed', 'stale'],
    ['malformed', 'unavailable'],
  ] as const)('rejects a %s chunk before resolving any images', async (windowed, code) => {
    const f = fixture('![](data:image/png;base64,' + 'A'.repeat(140000) + ')', { windowed })
    await expect(f.output()).rejects.toMatchObject({ code })
    expect(f.reads).toEqual([])
    expect(f.invoke).toHaveBeenCalledTimes(1)
  })
})
