import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Invoked inside the installed smoke driver's disposable Windows session.
export async function installedOutlineRegression(app, work, checkpoint) {
  const id = 'milkup.outline'
  const card = `article.plugin-summary-card[data-plugin-id="${id}"]`
  const toggle = card + ' button[role="switch"][data-plugin-action="toggle"]'
  const more = card + ' [data-plugin-card-more-trigger]'
  const panel = `[data-plugin-ui="${id}:outline-panel"]`
  const source = [
    '()tail',
    '# First',
    '- [ ] task',
    '## Second',
    '```js',
    'const n = 1',
    '```',
    '',
  ].join('\n')
  const file = path.join(work, 'outline-cards.md')
  const bytesHash = (bytes) => createHash('sha256').update(bytes).digest('hex')
  const attr = (selector, name) =>
    app.execute(
      'return document.querySelector(arguments[0])?.getAttribute(arguments[1]) ?? null',
      selector,
      name,
    )
  const exists = (selector) =>
    app.execute('return !!document.querySelector(arguments[0])', selector)
  const entry = () =>
    app.execute(
      "return window.__TAURI_INTERNALS__.invoke('plugin_catalog_read').then(s => s.entries.find(e => e.id === arguments[0]) ?? null)",
      id,
    )
  const list = async () => {
    const visible = await app.execute(
      'return !!document.querySelector("[data-app-menu]")?.getClientRects().length',
    )
    if (!visible) await app.click('[data-menu-toggle]')
    await app.click('[data-menu-section="plugins"]')
    if (await exists('[data-plugin-action="back"]')) await app.click('[data-plugin-action="back"]')
    await app.until(() => exists('article.plugin-summary-card'), 'installed plugin list populated')
  }
  const closeMenu = async () => {
    await app.click('[data-menu-close]')
    // The overlay still intercepts clicks during its closing animation.
    await app.until(
      () => exists('[data-app-menu][hidden]'),
      'menu has stopped intercepting editor and sidebar input',
    )
  }
  const switchTo = async (enabled) => {
    assert.equal(await attr(toggle, 'aria-checked'), String(!enabled))
    await app.click(toggle)
    await app.until(async () => {
      const e = await entry()
      return (
        e?.enabled === enabled &&
        !e.startAttempt &&
        (await attr(toggle, 'aria-checked')) === String(enabled)
      )
    }, 'card switch and native catalog agree: ' + enabled)
  }
  const editFocus = () => app.execute("document.querySelector('.milkup-input-proxy').focus()")
  const save = async (expected) => {
    await editFocus()
    await app.keys('s', true)
    await app.savedBytes(file, Buffer.from(expected))
    return bytesHash(await readFile(file))
  }
  await writeFile(file, source, { flag: 'wx' })
  const opened = await app.open(file)
  await list()
  const initial = await entry()
  const generation = initial?.pending?.generation ?? initial?.active
  assert.equal(generation?.sourcePath, 'bundled:milkup.outline-1.3.10.milkup-plugin')
  assert.equal(generation.manifest.version, '1.3.10')
  assert.equal(generation.manifest.host, 'worker')
  assert.deepEqual(generation.manifest.permissions, ['document:read'])
  await app.click(card + ' [data-plugin-action="details"]')
  await app.until(
    () =>
      app.execute(
        'return [...document.querySelectorAll(".plugin-meta dd")].some(e => e.textContent.trim() === "document:read")',
      ),
    'visible exact permission',
  )
  await app.click('[data-plugin-action="back"]')
  if ((await attr(toggle, 'aria-checked')) === 'true') await switchTo(false)
  if (generation.capabilityFingerprint !== generation.approvedFingerprint) {
    const described = await app.execute(
      'const e=document.querySelector(arguments[0]);return document.getElementById(e.getAttribute("aria-describedby"))?.innerText',
      toggle,
    )
    assert(described?.includes('document:read'))
  }
  await switchTo(true)
  const active = (await entry()).active
  assert(active?.verified && active.approvedFingerprint === active.capabilityFingerprint)
  await app.click(more)
  const menuCommand = card + ' [data-plugin-command="outline.collapseAll"]'
  const reload = card + ' [data-plugin-action="reload"]'
  for (const selector of [menuCommand, reload, card + ' [data-plugin-action="remove"]'])
    await app.visible(selector)
  await checkpoint('enabled-menu-and-permission', {
    origin: opened.url,
    sourcePath: active.sourcePath,
    version: active.manifest.version,
    permissions: active.manifest.permissions,
  })
  await app.click(more)
  await closeMenu()
  async function openOutlinePanel() {
    if ((await attr('[data-sidebar-toggle]', 'aria-pressed')) !== 'true')
      await app.click('[data-sidebar-toggle]')
    const expand = panel + ' .plugin-ui-panel-toggle'
    await app.visible(expand)
    if ((await attr(expand, 'aria-expanded')) === 'false') await app.click(expand)
  }
  await openOutlinePanel()
  const titles = () =>
    app.execute(
      'return [...document.querySelectorAll(arguments[0]+" .plugin-list-item")].map(e=>[e.textContent, e.closest("[aria-level]")?.getAttribute("aria-level")])',
      panel,
    )
  await app.until(async () => (await titles()).length === 2, 'hierarchy rendered')
  assert.deepEqual(await titles(), [
    ['First', '1'],
    ['Second', '2'],
  ])
  await app.click(
    panel + ' [aria-level="2"] .plugin-list-item, ' + panel + ' .plugin-list-item[aria-level="2"]',
  )
  const current = () =>
    app.execute(
      'return document.querySelector(arguments[0]+" .plugin-list-item[aria-current=location]")?.textContent',
      panel,
    )
  await app.until(
    async () =>
      (await app.state()).cursor === source.indexOf('## Second') && (await current()) === 'Second',
    'heading click reveals exact source offset',
  )
  await editFocus()
  await app.keys('\uE011', true)
  await app.until(async () => (await app.state()).cursor === 0, 'document start')
  // Move onto the first heading. There is no containing heading on line one.
  await app.keys('\uE015')
  await app.until(async () => (await current()) === 'First', 'outline follows editor caret')
  await checkpoint('hierarchy-and-navigation', {
    titles: await titles(),
    cursor: (await app.state()).cursor,
  })
  const documentId = () =>
    app.execute('return document.querySelector(\'[data-stat="document-id"]\')?.textContent')
  const expectTitles = (expected, label) =>
    app.until(async () => JSON.stringify(await titles()) === JSON.stringify(expected), label)
  const firstDocument = await documentId()
  await editFocus()
  await app.keys('n', true)
  await app.until(async () => (await documentId()) !== firstDocument, 'second document opened')
  const secondDocument = await documentId()
  await app.keys('1', true)
  await editFocus()
  await app.keys('# Parent\uE007### Child')
  await expectTitles(
    [
      ['Parent', '1'],
      ['Child', '3'],
    ],
    'added headings replace previous document',
  )
  await app.click(panel + ' .plugin-list-item[aria-level="3"]')
  await app.until(async () => (await app.state()).cursor === '# Parent\n'.length, 'child offset')
  await app.keys('\uE011')
  await app.keys('#')
  await app.keys('\uE010')
  await app.keys(' renamed')
  await expectTitles(
    [
      ['Parent', '1'],
      ['Child renamed', '4'],
    ],
    'renamed and demoted heading',
  )
  await app.keys('\uE011')
  await app.keys('\uE017\uE017\uE017\uE017')
  await expectTitles([['Parent', '1']], 'heading converted to ordinary text')
  await checkpoint('edited-second-document', {
    firstDocument,
    secondDocument,
    titles: await titles(),
  })

  // Discard only the disposable second document before stopping the owned process.
  await app.keys('n', true)
  await app.click('[data-close-confirm-action="discard"]')
  await app.until(async () => (await documentId()) !== secondDocument, 'discard completed')
  await app.close()
  await app.open(file)
  await openOutlinePanel()
  await expectTitles(
    [
      ['First', '1'],
      ['Second', '2'],
    ],
    'original document repopulates after restart',
  )
  assert.equal((await entry())?.enabled, true)
  await checkpoint('reopened-enabled', {
    sourceSha256: bytesHash(await readFile(file)),
    titles: await titles(),
  })
  await list()
  await switchTo(false)
  await app.until(async () => !(await exists(panel)), 'outline panel removed immediately')
  await app.click(more)
  assert(!(await exists(menuCommand)) && !(await exists(reload)))
  await app.visible(card + ' [data-plugin-action="export"]')
  await app.click(more)
  await app.close()
  await app.open(file)
  await list()
  assert.equal((await entry())?.enabled, false)
  assert.equal(await attr(toggle, 'aria-checked'), 'false')
  assert(!(await exists(panel)))
  await checkpoint('reopened-disabled', { enabled: false })
  await switchTo(true)
  await closeMenu()
  await openOutlinePanel()
  await app.until(async () => (await titles()).length === 2, 'outline restored without restart')
  await list()
  await app.click(more)
  await app.click(card + ' [data-plugin-action="remove"]')
  await app.until(
    async () => (await entry())?.tombstone && !(await exists(card)) && !(await exists(panel)),
    'uninstall removes card and contributions',
  )
  await closeMenu()
  assert.equal((await readFile(file)).toString(), source)
  await checkpoint('disable-reenable-uninstall', { originalSha256: bytesHash(Buffer.from(source)) })

  await app.keys('2', true)
  await app.click('.milkup-task-marker')
  await app.until(
    async () => (await attr('.milkup-task-marker', 'data-checked')) === 'true',
    'task switched',
  )
  let expected = source.replace('- [ ] task', '- [x] task')
  await checkpoint('task-toggle', { savedSha256: await save(expected) })
  const picker = 'select[aria-label="Code language"]'
  await app.select(picker, 'python')
  expected = expected.replace('```js', '```python')
  await checkpoint('ordinary-fence-language', { savedSha256: await save(expected) })
  await app.keys('1', true)
  await editFocus()
  await app.keys('\uE011', true)
  await app.keys('\uE014')
  await app.keys('abc123')
  await app.until(async () => (await app.state()).cursor === 7, '#255 caret inside brackets')
  await delay(2500)
  assert.equal((await app.state()).cursor, 7)
  await app.keys('X')
  expected = expected.replace('()tail', '(abc123X)tail')
  await checkpoint('issue-255-delayed-caret', { delayMs: 2500, savedSha256: await save(expected) })
  await app.close()
  await app.open(file)
  await list()
  assert((await entry())?.tombstone && !(await exists(card)))
  assert.deepEqual(await readFile(file), Buffer.from(expected))
  await checkpoint('reopened', { finalSha256: bytesHash(await readFile(file)) })
  await app.close()
}
