import { expect, it, vi } from 'vitest'
import { createMarkdownClipboardPayload } from './clipboard'
const source = '| 名称 | Value |\r\n| :--- | ---: |\r\n| A & <x> | **1**<br>two |\r\n'
it('keeps exact Unicode/CRLF Markdown plus semantic HTML table in live copy', () => {
  const p = createMarkdownClipboardPayload(source, true)
  expect(p.text).toBe(source)
  expect(p.html).toContain('<table border="1"')
  expect(p.html).toContain('<thead><tr>')
  expect(p.html).toContain('<tbody><tr>')
  expect(p.html).toContain('A &amp; &lt;x&gt;')
  expect(p.html).toContain('<strong>1</strong><br>two')
  expect(p.html).toContain('text-align:right')
})
it('source copy and incomplete table selections stay exact plain text', () => {
  expect(createMarkdownClipboardPayload(source, false)).toEqual({ text: source })
  expect(createMarkdownClipboardPayload('A | B', true)).toEqual({ text: 'A | B' })
})
it('escapes attributes and raw HTML, and blocks executable URLs in rich clipboard', () => {
  const p = createMarkdownClipboardPayload(
    '| A | B |\n| --- | --- |\n| <script>alert(1)</script> | [click](javascript:alert) |',
    true,
  )
  expect(p.html).not.toContain('<script>')
  expect(p.html).toContain('&lt;script&gt;')
  expect(p.html).toContain('<a href="">click</a>')
  expect(p.html).not.toContain('href="javascript:')
})
it('preserves escaped pipes and inline code without treating code as a table', () => {
  const p = createMarkdownClipboardPayload('| A | B |\n| --- | --- |\n| a\\|b | `x` |', true)
  expect(p.html).toContain('a|b')
  expect(p.html).toContain('<code>x</code>')
  expect(createMarkdownClipboardPayload('```\n' + source + '```', true).html).toBeUndefined()
})

it('preserves linked image markup while giving rich destinations a portable image', () => {
  const image = String.raw`![图\]一](<目录/图 (1).png> "图片标题")`
  const source = `开头😀\r\n[${image}](https://example.invalid/view "链接标题")\r\n结尾`
  const resolve = vi.fn(() => 'data:image/png;base64,AQID')
  const result = createMarkdownClipboardPayload(source, true, [], resolve)
  expect(result.text).toBe(source)
  const from = source.indexOf(image)
  expect(resolve).toHaveBeenCalledWith(
    '目录/图 (1).png',
    { from, to: from + image.length },
    expect.any(Number),
  )
  expect(result.html).toContain('href="https://example.invalid/view" title="链接标题"')
  expect(result.html).toContain(
    '<img src="data:image/png;base64,AQID" alt="图]一" title="图片标题">',
  )
  expect(result.html).not.toContain('目录/')
})

it.each([
  'blob:temporary',
  'file:///private.png',
  'https://example.invalid/x',
  'data:image/svg+xml;base64,AQID',
  'data:image/png;base64,%%%',
])('never puts an unauthorized image source into rich clipboard data: %s', (unsafe) => {
  const markdown = '![<图>](a.png)'
  const resolve = () => unsafe
  expect(createMarkdownClipboardPayload(markdown, true, [], resolve)).toEqual({ text: markdown })
  const table = `| A | B |\n| --- | --- |\n| ${markdown} | 文本 |`
  const copied = createMarkdownClipboardPayload(table, true, undefined, resolve)
  expect(copied.text).toBe(table)
  expect(copied.html).toContain('<table border="1"')
  expect(copied.html).toContain('&lt;图&gt;')
  expect(copied.html).not.toContain('<img ')
  expect(copied.html).not.toContain(unsafe)
})

it('omits unavailable images from table HTML without exposing their original locations', () => {
  const table = '| 图片 | 数值 |\n|---|---|\n| ![外部](https://private.invalid/image) | 1 |'
  const copied = createMarkdownClipboardPayload(table, true)
  expect(copied.text).toBe(table)
  expect(copied.html).toContain('外部')
  expect(copied.html).not.toContain('private.invalid')
})

it('does not resolve images inside code, partial links or source-mode copies', () => {
  const resolve = vi.fn(() => 'data:image/png;base64,AQID')
  for (const markdown of [
    '`![a](a.png)`',
    '```md\n![a](a.png)\n```',
    '[![a](a.png)](',
    '![](a.png',
  ]) {
    expect(createMarkdownClipboardPayload(markdown, true, [], resolve)).toEqual({ text: markdown })
  }
  const raw = '![a](a.png)'
  expect(createMarkdownClipboardPayload(raw, false, [], resolve)).toEqual({ text: raw })
  expect(resolve).not.toHaveBeenCalled()
})

it('preserves exact text when resource limits prevent a complete rich copy', () => {
  const markdown = '![a](a.png) ![b](b.png)'
  const resolve = vi
    .fn()
    .mockReturnValueOnce('data:image/png;base64,AQID')
    .mockImplementation(() => {
      throw new RangeError('too large')
    })
  expect(createMarkdownClipboardPayload(markdown, true, [], resolve)).toEqual({ text: markdown })
  expect(resolve.mock.calls[1]![2]).toBeLessThan(resolve.mock.calls[0]![2])
})
