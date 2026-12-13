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

// This exercises Chromium's composition pipeline. OS candidate choice and
// native file dialogs still require an installed-product run.
for (const windowed of [false, true]) {
  for (const mode of ['source', 'live'] as const) {
    test(`${windowed ? 'windowed' : 'ordinary'} ${mode} keeps the IME target across drag, cancellation and Unicode clicks`, async ({
      page,
    }, info) => {
      const padding = windowed ? ('\r\n' + 'padding text '.repeat(8)).repeat(24000) : ''
      const file = await openFixture(page, info, 'A旧😀B\r\nkeep 👩🏽‍💻 tail' + padding)
      if (mode === 'source') await page.keyboard.press('Control+1')
      await expect(page.locator('.milkup-source-document-view')).toHaveCount(windowed ? 1 : 0)
      const input = page.locator('.milkup-input-proxy')
      const cursor = page.locator('.milkup-cursor')
      const preedit = page.locator('.milkup-composition')
      const first = page.locator('.milkup-line[data-line="1"]')
      const second = page.locator('.milkup-line[data-line="2"]')
      const ime = await page.context().newCDPSession(page)
      const compose = (text: string) =>
        ime.send('Input.imeSetComposition', {
          text,
          selectionStart: text.length,
          selectionEnd: text.length,
        })
      await input.focus()
      await page.keyboard.press('Control+Home')
      await page.keyboard.press('ArrowRight')
      await expect(cursor).toHaveAttribute('data-position', '1')
      const anchor = await input.evaluate((element) => [element.style.left, element.style.top])
      await page.keyboard.press('Shift+ArrowRight')
      await page.keyboard.press('Shift+ArrowRight')
      await expect(cursor).toHaveAttribute('data-position', '4')
      await compose('ni')
      await expect(preedit).toHaveText('ni')
      await expect(cursor).toHaveAttribute('data-position', '1')
      // A shortcut without isComposing must not close a still-clean document
      // or change mode under the native candidate.
      for (const key of ['w', mode === 'source' ? '2' : '1']) {
        const prevented = await input.evaluate((element, key) => {
          const event = new KeyboardEvent('keydown', {
            key,
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
          })
          element.dispatchEvent(event)
          return event.defaultPrevented
        }, key)
        expect(prevented).toBe(true)
      }
      await expect(page.locator('.milkup-editor')).toHaveAttribute('data-mode', mode)
      await expect(preedit).toHaveText('ni')
      expect(await input.evaluate((element) => [element.style.left, element.style.top])).toEqual(
        anchor,
      )
      await compose('')
      await expect(preedit).toHaveCount(0)
      await expect(cursor).toHaveAttribute('data-position', '4')
      await expect(first).toHaveText('A旧😀B')

      await compose('ni')
      const other = await second.boundingBox()
      if (!other) throw new Error('Second row is not visible')
      await page.mouse.move(other.x + 3, other.y + other.height / 2)
      await page.mouse.down()
      await page.mouse.move(other.x + 40, other.y + other.height / 2, { steps: 4 })
      await page.mouse.up()
      await expect(input).toBeFocused()
      await expect(preedit).toHaveText('ni')
      await expect(cursor).toHaveAttribute('data-position', '1')
      await page.screenshot({ path: info.outputPath('preedit-target.png') })
      await ime.send('Input.insertText', { text: '你' })
      await expect(first).toHaveText('A你B')
      await expect(second).toHaveText('keep 👩🏽‍💻 tail')
      await page.keyboard.press('Control+z')
      await expect(first).toHaveText('A旧😀B')
      await page.keyboard.press('Control+Shift+z')
      await expect(first).toHaveText('A你B')

      const glyph = await second.evaluate((line, emoji) => {
        const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT)
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const index = node.textContent?.indexOf(emoji) ?? -1
          if (index < 0) continue
          const range = document.createRange()
          range.setStart(node, index)
          range.setEnd(node, index + emoji.length)
          const rect = range.getBoundingClientRect()
          return { left: rect.left, width: rect.width, y: rect.top + rect.height / 2 }
        }
        throw new Error('Emoji missing')
      }, '👩🏽‍💻')
      expect(glyph.width).toBeGreaterThan(0)
      const before = 'A你B\r\nkeep '
      await page.mouse.click(glyph.left + glyph.width * 0.25, glyph.y)
      await expect(cursor).toHaveAttribute('data-position', String(before.length))
      await page.mouse.click(glyph.left + glyph.width * 0.75, glyph.y)
      const prefix = before + '👩🏽‍💻'
      await expect(cursor).toHaveAttribute('data-position', String(prefix.length))
      for (const text of ['文', '文']) {
        await compose('wen')
        await ime.send('Input.insertText', { text })
      }
      await ime.send('Input.insertText', { text: '，。？！：；' })
      const committed = prefix + '文文，。？！：；'
      await expect(cursor).toHaveAttribute('data-position', String(committed.length))
      await page.waitForTimeout(2600)
      await expect(cursor).toHaveAttribute('data-position', String(committed.length))
      await page.keyboard.type('X')
      await page.keyboard.press('Control+s')
      const expected = Buffer.from(committed + 'X tail' + padding)
      await expect.poll(async () => (await readFile(file)).equals(expected)).toBe(true)
      await expect(page.locator('[data-save-label]')).toContainText('已保存')
      await page.keyboard.press('Control+w')
      await expect(page.getByRole('heading', { name: '未命名' })).toBeVisible()
      await page.getByRole('button', { name: '菜单', exact: true }).click()
      await page.getByRole('button', { name: '打开', exact: true }).click()
      await expect(page.locator('#app')).toHaveAttribute('data-loading', 'ready')
      await expect(first).toHaveText('A你B')
      await expect(second).toHaveText('keep 👩🏽‍💻文文，。？！：；X tail')
      const reopened = await readFile(file)
      expect(reopened.equals(expected)).toBe(true)
      await info.attach('ime-fixture.json', {
        contentType: 'application/json',
        body: JSON.stringify({
          mode,
          windowed,
          browser: page.context().browser()?.version(),
          input: 'Chromium CDP',
          bytes: reopened.length,
          sha256: createHash('sha256').update(reopened).digest('hex'),
        }),
      })
    })
  }
}
