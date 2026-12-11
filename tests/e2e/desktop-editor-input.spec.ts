import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { expect, test, type Page, type TestInfo } from '@playwright/test'

// Replace the file-dialog and disk boundary in a browser. Editor input,
// navigation, command dispatch, undo and the application save path are real.
async function openFixture(page: Page, info: TestInfo, text: string) {
  const file = info.outputPath('document.md')
  const hash = (value: string) => createHash('sha256').update(value).digest('hex')
  await writeFile(file, text)
  await page.exposeBinding('readEditorFixture', async () => {
    const value = await readFile(file, 'utf8')
    return { text: value, size: Buffer.byteLength(value), hash: hash(value) }
  })
  await page.exposeBinding('saveEditorFixture', async (_, value: string) => {
    await writeFile(file, value)
    return hash(value)
  })
  await page.route(/\/src\/file-service\.ts(?:\?|$)/, async (route) => {
    const response = await route.fetch()
    const original = await response.text()
    const body = original.replace(
      'function createDesktopFileService() {',
      `function createDesktopFileService() {
        const service = createMockFileService()
        const path = ${JSON.stringify(file)}
        service.selectOpenFile = async () => path
        service.getFileMetadata = async () => ({ path, sizeBytes: (await window.readEditorFixture()).size, readonly: false })
        service.openPath = async () => {
          const {text, hash} = await window.readEditorFixture()
          return {documentId: 'editor-regression', file: {path}, text, diskSnapshotHash: hash}
        }
        service.saveFile = async (session, text) => ({
          documentId: session.documentId, file: {path}, diskSnapshotHash: await window.saveEditorFixture(text)
        })
        return service;`,
    )
    expect(body).not.toBe(original)
    await route.fulfill({ response, body })
  })
  await page.goto('/')
  await page.getByRole('button', { name: '菜单', exact: true }).click()
  await page.getByRole('button', { name: '打开', exact: true }).click()
  await expect(page.locator('#app')).toHaveAttribute('data-loading', 'ready')
  await page.keyboard.press('Control+2')
  return file
}

for (const windowed of [false, true]) {
  test(`${windowed ? 'windowed' : 'ordinary'} live input uses hyphen-space and one clickable task control`, async ({
    page,
  }, info) => {
    const padding = windowed ? ('padding text '.repeat(8) + '\n').repeat(24000) : ''
    const initial = padding + '-\t[X]\tloaded\n\ninput\n'
    const file = await openFixture(page, info, initial)
    await expect(page.locator('.milkup-source-document-view')).toHaveCount(windowed ? 1 : 0)
    await page.locator('.milkup-input-proxy').focus()
    await page.keyboard.press('Control+End')
    const loaded = page.locator('.milkup-line').filter({ hasText: 'loaded' })
    await expect(loaded.getByRole('checkbox')).toBeChecked()
    const row = page.locator('.milkup-line').last()
    await page.keyboard.type('+ ')
    await expect(row).toHaveJSProperty('textContent', '+ ')
    await expect(row.locator('.milkup-list-marker')).toHaveCount(0)
    await page.keyboard.press('Enter')
    await page.keyboard.type('* ')
    await expect(row).toHaveJSProperty('textContent', '* ')
    await expect(row.locator('.milkup-list-marker')).toHaveCount(0)
    await page.keyboard.press('Enter')
    await page.keyboard.type('-')
    await expect(row.locator('.milkup-list-marker')).toHaveCount(0)
    await page.keyboard.press('Space')
    await expect(row.locator('.milkup-list-marker')).toBeVisible()
    await page.keyboard.type('[ ] task')
    const checkbox = row.getByRole('checkbox')
    await expect(checkbox).not.toBeChecked()
    await expect(row.locator('.milkup-list-marker:visible')).toHaveCount(0)
    await checkbox.click()
    await expect(checkbox).toBeChecked()
    await page.screenshot({ path: info.outputPath('task-checked.png') })
    await page.keyboard.press('Control+1')
    await expect(row).toHaveText('- [x] task')
    await page.keyboard.press('Control+s')
    const expected = Buffer.from(initial + '+ \n* \n- [x] task')
    await expect.poll(async () => (await readFile(file)).equals(expected)).toBe(true)
  })
}

test('long document preserves a clicked caret between brackets across idle typing and undo', async ({
  page,
}, info) => {
  const prefix = ('padding text '.repeat(8) + '\r\n').repeat(24000)
  const tail = 'tail (a) end'
  const file = await openFixture(page, info, prefix + tail)
  await expect(page.locator('.milkup-source-document-view')).toHaveCount(1)
  await page.locator('.milkup-input-proxy').focus()
  await page.keyboard.press('Control+End')
  const row = page.locator('.milkup-line[data-line="24001"]')
  await expect(row).toBeInViewport()
  const point = await row.evaluate((line) => {
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const offset = node.textContent?.indexOf(')') ?? -1
      if (offset < 0) continue
      const range = document.createRange()
      range.setStart(node, offset)
      range.collapse(true)
      const rect = range.getBoundingClientRect()
      return { x: rect.left, y: rect.top + rect.height / 2 }
    }
    throw new Error('closing bracket missing')
  })
  await page.mouse.click(point.x, point.y)
  await page.keyboard.type('A')
  await expect(row).toHaveText('tail (aA) end')
  const caret = page.locator('.milkup-cursor')
  const afterA = String(prefix.length + 'tail (aA'.length)
  await expect(caret).toHaveAttribute('data-position', afterA)
  // Issue #255 reports movement after 1-2 seconds without another input.
  await page.waitForTimeout(2200)
  await expect(caret).toHaveAttribute('data-position', afterA)
  await page.keyboard.type('7')
  await expect(row).toHaveText('tail (aA7) end')
  await page.screenshot({ path: info.outputPath('caret-after-idle.png') })
  await page.keyboard.press('Control+z')
  await expect(row).toHaveText(/^tail \(aA?\) end$/)
  await page.keyboard.press('Control+Shift+z')
  await expect(row).toHaveText('tail (aA7) end')
  await page.keyboard.press('Control+s')
  const expected = Buffer.from(prefix + 'tail (aA7) end')
  await expect.poll(async () => (await readFile(file)).equals(expected)).toBe(true)
})

test('save, close, reopen and undo preserve Unicode and CRLF through desktop commands', async ({
  page,
}, info) => {
  const initial = '# header\r\n\r\nround (中😀)'
  const file = await openFixture(page, info, initial)
  await page.locator('.milkup-input-proxy').focus()
  await page.keyboard.press('Control+End')
  await page.keyboard.insertText(' added')
  const tail = page.locator('.milkup-line').last()
  await expect(tail).toHaveText('round (中😀) added')
  await page.keyboard.press('Control+z')
  await expect(tail).toHaveText('round (中😀)')
  await page.keyboard.press('Control+Shift+z')
  await expect(tail).toHaveText('round (中😀) added')
  await page.keyboard.press('Control+s')
  const expected = Buffer.from(initial + ' added')
  await expect.poll(async () => (await readFile(file)).equals(expected)).toBe(true)
  await expect(page.locator('[data-save-label]')).toContainText('已保存')
  await page.keyboard.press('Control+w')
  await expect(page.getByRole('heading', { name: '未命名' })).toBeVisible()
  await page.getByRole('button', { name: '菜单', exact: true }).click()
  await page.getByRole('button', { name: '打开', exact: true }).click()
  await expect(page.locator('#app')).toHaveAttribute('data-loading', 'ready')
  await expect(tail).toHaveText('round (中😀) added')
  await page.screenshot({ path: info.outputPath('reopened.png') })
})
