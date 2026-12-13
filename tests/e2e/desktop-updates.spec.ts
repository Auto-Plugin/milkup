import { expect, test, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'

const appVersion = JSON.parse(await readFile('package.json', 'utf8')).version as string

async function fixture(page: Page, mode = 'valid', discoveryMode = 'available') {
  // Built-in host controller and protected install gate; only native transport is replaced.
  await page.addInitScript(
    ({ mode, discoveryMode }) => {
      const state = {
        mode,
        discoveryMode,
        installs: 0,
        cancels: 0,
        downloads: 0,
        checks: 0,
        discoveries: 0,
        opens: 0,
        failOpen: false,
      }
      const host = window as unknown as {
        releaseFixture: typeof state
        releaseTransport: unknown
        officialTransport: unknown
      }
      host.releaseFixture = state
      host.officialTransport = {
        async check() {
          state.discoveries++
          await new Promise((resolve) => setTimeout(resolve, 100))
          if (state.discoveryMode === 'offline') throw Error('离线')
          if (state.discoveryMode === 'indeterminate') return { status: 'indeterminate' }
          return { status: state.discoveryMode, version: '2.2.0' }
        },
        async open(...args: unknown[]) {
          if (args.length) throw Error('Unexpected release URL or arguments')
          state.opens++
          if (state.failOpen) {
            state.failOpen = false
            throw Error('No default browser')
          }
        },
      }
      host.releaseTransport = {
        async check() {
          state.checks++
          await new Promise((resolve) => setTimeout(resolve, 180))
          if (state.mode === 'offline') throw Error('检查失败：离线')
          return {
            configured: state.mode !== 'unconfigured',
            channel: 'beta',
            update:
              state.mode === 'current' || state.mode === 'unconfigured'
                ? null
                : {
                    token: 1,
                    version: '2.1.0',
                    notes: '改进编辑\n<script>说明按纯文本展示</script>',
                    date: null,
                  },
          }
        },
        async download(_token: number, progress: (event: unknown) => void) {
          ++state.downloads
          const cancellation = state.cancels
          for (const received of [2048, 8192]) {
            progress({
              phase: 'downloading',
              received,
              total: state.mode === 'unknown' ? null : 8192,
            })
            await new Promise((resolve) => setTimeout(resolve, 300))
            if (state.cancels !== cancellation) throw Error('下载取消')
          }
          progress({ phase: 'verifying', received: 8192, total: null })
          if (state.mode === 'signature') throw Error('签名校验失败')
        },
        async cancel() {
          state.cancels++
        },
        async install() {
          state.installs++
          throw Error('测试安装器失败：保留编辑器')
        },
      }
    },
    { mode, discoveryMode },
  )
  await page.route(/\/src\/official-release\.ts(?:\?|$)/, async (route) => {
    const response = await route.fetch()
    const body = (await response.text()).replace(
      'function nativeOfficialReleases() {',
      'function nativeOfficialReleases() { return window.officialTransport;',
    )
    await route.fulfill({ response, body })
  })
  await page.route(/\/src\/plugin-release-service\.ts(?:\?|$)/, async (route) => {
    const response = await route.fetch()
    const body = (await response.text()).replace(
      'function nativeReleaseTransport() {',
      'function nativeReleaseTransport() { return window.releaseTransport;',
    )
    await route.fulfill({ response, body })
  })
  await page.goto('/')
}
async function open(page: Page) {
  await page.getByRole('button', { name: '菜单', exact: true }).click()
  await page.locator('[data-menu-section="about"]').click()
  await expect(panel(page)).toBeVisible()
}
const panel = (page: Page) => page.locator('[data-menu-panel="about"]')
const checkCount = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { releaseFixture: { checks: number } }).releaseFixture.checks,
  )
const discoveryCount = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { releaseFixture: { discoveries: number } }).releaseFixture.discoveries,
  )
async function checkSignedChannel(page: Page) {
  await panel(page).getByText('签名安装渠道', { exact: true }).click()
  await panel(page).getByRole('button', { name: '检查签名安装渠道', exact: true }).click()
}
const installCount = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { releaseFixture: { installs: number } }).releaseFixture.installs,
  )
async function ready(page: Page) {
  await open(page)
  await checkSignedChannel(page)
  await panel(page).getByRole('button', { name: '下载更新', exact: true }).click()
  await expect(panel(page).getByRole('button', { name: '请求安装更新', exact: true })).toBeVisible()
}

test('About owns updates and checks once at startup without plugin enablement', async ({
  page,
}) => {
  await fixture(page, 'unconfigured')
  await open(page)
  await expect(panel(page)).toContainText(appVersion)
  await expect(panel(page)).toContainText('GitHub 有适用于此平台的新版本 2.2.0')
  await expect(panel(page).getByRole('button', { name: '检查更新', exact: true })).toBeEnabled()
  expect(await discoveryCount(page)).toBe(1)
  expect(await checkCount(page)).toBe(0)
  await page.keyboard.press('Escape')
  await expect(panel(page)).toBeHidden()
  await open(page)
  expect(await discoveryCount(page)).toBe(1)
  expect(await checkCount(page)).toBe(0)
  await panel(page).getByRole('button', { name: '在 GitHub 查看此版本' }).click()
  const counters = await page.evaluate(
    () => (window as unknown as { releaseFixture: object }).releaseFixture,
  )
  expect(counters).toMatchObject({ opens: 1, checks: 0, downloads: 0, installs: 0 })
  await checkSignedChannel(page)
  await expect(panel(page)).toContainText('尚未配置')
  expect(await checkCount(page)).toBe(1)
  await page.getByRole('button', { name: '插件', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Milkup Updates 详情', exact: true })).toHaveCount(
    0,
  )
  await expect(page.getByRole('button', { name: '打开 软件更新', exact: true })).toHaveCount(0)
})

test('disabling startup checks survives reload and keeps manual discovery independent', async ({ page }) => {
  await fixture(page)
  await open(page)
  const startup = panel(page).getByRole('checkbox', { name: '启动时检查更新' })
  const refresh = panel(page).getByRole('button', { name: '检查更新', exact: true })
  await expect(startup).toBeChecked()
  expect(await discoveryCount(page)).toBe(1)
  await startup.uncheck()

  await page.reload()
  await open(page)
  await expect(startup).not.toBeChecked()
  await expect(refresh).toBeEnabled()
  expect(await discoveryCount(page)).toBe(0)
  await expect(page.locator('[data-application-update-dot]')).toBeHidden()
  await expect(panel(page).getByRole('button', { name: '在 GitHub 查看此版本' })).toBeHidden()

  await refresh.click()
  await expect(page.locator('[data-application-update-dot]')).toBeVisible()
  expect(await discoveryCount(page)).toBe(1)
  expect(await checkCount(page)).toBe(0)
  expect(await installCount(page)).toBe(0)

  await startup.check()
  await page.reload()
  await open(page)
  await expect(startup).toBeChecked()
  await expect(page.locator('[data-application-update-dot]')).toBeVisible()
  expect(await discoveryCount(page)).toBe(1)
  expect(await checkCount(page)).toBe(0)
})

test('an unreadable startup preference leaves only manual checks enabled', async ({ page }) => {
  await page.addInitScript(() => {
    const read = Storage.prototype.getItem
    Storage.prototype.getItem = function (key) {
      if (key === 'milkup.desktop.officialReleases.checkOnStartup') throw new Error('Unavailable')
      return read.call(this, key)
    }
  })
  await fixture(page)
  await open(page)
  await expect(panel(page).getByRole('checkbox', { name: '启动时检查更新' })).toBeDisabled()
  await expect(panel(page)).toContainText('无法读取启动检查设置')
  expect(await discoveryCount(page)).toBe(0)
  await panel(page).getByRole('button', { name: '检查更新', exact: true }).click()
  await expect(panel(page).getByRole('button', { name: '在 GitHub 查看此版本' })).toBeVisible()
  expect(await discoveryCount(page)).toBe(1)
  expect(await checkCount(page)).toBe(0)
})

test('a failed preference write restores the persisted opt-out', async ({ page }) => {
  await page.addInitScript(() => {
    const key = 'milkup.desktop.officialReleases.checkOnStartup'
    localStorage.setItem(key, 'false')
    const write = Storage.prototype.setItem
    Storage.prototype.setItem = function (name, value) {
      if (name === key) throw new Error('Quota exceeded')
      write.call(this, name, value)
    }
  })
  await fixture(page)
  await open(page)
  const startup = panel(page).getByRole('checkbox', { name: '启动时检查更新' })
  await startup.click()
  await expect(startup).not.toBeChecked()
  await expect(panel(page)).toContainText('无法保存启动检查设置')
  expect(await discoveryCount(page)).toBe(0)
})

test('only a user action opens the selected release and a failed browser launch is retryable', async ({
  page,
}) => {
  await page.setViewportSize({ width: 760, height: 520 })
  await fixture(page, 'unconfigured')
  await open(page)
  const view = panel(page).getByRole('button', { name: '在 GitHub 查看此版本' })
  const calls = () =>
    page.evaluate(() => (window as unknown as { releaseFixture: object }).releaseFixture)
  const idle = { discoveries: 1, checks: 0, downloads: 0, installs: 0, cancels: 0 }
  await expect(view).toBeVisible()
  await expect(panel(page)).toContainText('请前往发布页手动下载和安装')
  await view.evaluate((button: HTMLButtonElement) => button.click())
  expect(await calls()).toMatchObject({ ...idle, opens: 0 })

  await page.evaluate(() => {
    ;(window as unknown as { releaseFixture: { failOpen: boolean } }).releaseFixture.failOpen = true
  })
  await view.press('Enter')
  await expect(panel(page).getByRole('alert')).toContainText('无法打开 GitHub')
  await expect(view).toBeFocused()
  await expect(view).toBeEnabled()
  await expect(page.locator('[data-application-update-dot]')).toBeVisible()
  expect(await calls()).toMatchObject({ ...idle, opens: 1 })
  await view.click()
  await expect(panel(page).getByRole('alert')).toBeHidden()
  await expect(view).toHaveAttribute('aria-busy', 'false')
  expect(await calls()).toMatchObject({ ...idle, opens: 2 })
})

test('offline retry never claims current or displays an update badge', async ({ page }) => {
  await fixture(page, 'valid', 'offline')
  await open(page)
  await expect(panel(page).getByRole('alert')).toContainText('无法检查 GitHub')
  await expect(panel(page)).not.toContainText('未发现比当前版本更新')
  await expect(page.locator('[data-application-update-dot]')).toBeHidden()
  await page.evaluate(() => {
    ;(
      window as unknown as { releaseFixture: { discoveryMode: string } }
    ).releaseFixture.discoveryMode = 'current'
  })
  await panel(page).getByRole('button', { name: '检查更新', exact: true }).click()
  await expect(panel(page)).toContainText('未发现比当前版本更新')
  expect(await discoveryCount(page)).toBe(2)
  expect(await checkCount(page)).toBe(0)
})

test('a known update sets the About badge and a failed replacement check clears it', async ({
  page,
}) => {
  await fixture(page)
  await open(page)
  await expect(page.locator('[data-application-update-dot]')).toBeVisible()
  const check = page
    .locator('[data-app-version]')
    .locator('..')
    .locator('[data-application-update-action="discover"]')
  await expect(check.locator('svg')).toHaveCount(1)
  await page.evaluate(() => {
    ;(
      window as unknown as { releaseFixture: { discoveryMode: string } }
    ).releaseFixture.discoveryMode = 'offline'
  })
  await check.click()
  await expect(page.locator('[data-application-update-dot]')).toBeHidden()
  await expect(panel(page).getByRole('alert')).toContainText('无法检查 GitHub')
  await expect(check).toBeFocused()
  await expect(check).toHaveAttribute('aria-disabled', 'false')
  await expect(panel(page).getByRole('button', { name: '下载更新', exact: true })).toHaveCount(0)
  expect(await discoveryCount(page)).toBe(2)
  expect(await checkCount(page)).toBe(0)
})

test('an enabled legacy Updates record stays preserved but never loads or contributes UI', async ({
  page,
}) => {
  const manifest = JSON.parse(await readFile('plugins/updates/plugin.json', 'utf8'))
  let legacyRequests = 0
  await page.route('**/plugins/updates/**', (route) => {
    legacyRequests++
    return route.abort()
  })
  await page.addInitScript((manifest) => {
    localStorage.setItem(
      'milkup.desktop.plugins.registry.v1',
      JSON.stringify({
        version: 1,
        auditRecords: [],
        records: [
          {
            manifest,
            manifestPath: '/plugins/updates/plugin.json',
            rootPath: '/plugins/updates',
            sourcePath: '/plugins/updates/plugin.json',
            dataRoot: 'milkup://plugin-data/milkup.updates',
            storageRoot: 'milkup://plugin-storage/milkup.updates',
            state: 'enabled',
            enabled: true,
            installedAt: 1,
            updatedAt: 1,
            trust: 'development',
            approvals: { permissions: ['app:updates'], hosts: ['worker'] },
            errors: [],
          },
        ],
      }),
    )
    localStorage.setItem(
      'milkup.plugin.storage.milkup.updates.synthetic-preferences',
      'keep this synthetic data',
    )
  }, manifest)
  await fixture(page, 'unconfigured')
  await open(page)
  await checkSignedChannel(page)
  await expect(panel(page)).toContainText('尚未配置')
  await page.getByRole('button', { name: '插件', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Milkup Updates 详情', exact: true })).toHaveCount(
    0,
  )
  await expect(page.locator('[data-plugin-ui="milkup.updates:updates-modal"]')).toHaveCount(0)
  expect(legacyRequests).toBe(0)
  expect(await checkCount(page)).toBe(1)
  const stored = await page.evaluate(() => ({
    registry: JSON.parse(localStorage.getItem('milkup.desktop.plugins.registry.v1')!),
    data: localStorage.getItem('milkup.plugin.storage.milkup.updates.synthetic-preferences'),
  }))
  expect(stored.data).toBe('keep this synthetic data')
  expect(stored.registry.records).toContainEqual(
    expect.objectContaining({
      manifest: expect.objectContaining({ id: 'milkup.updates' }),
      enabled: false,
    }),
  )
})

test('About shows plain notes and unknown progress; cancellation and retry use guarded release IDs', async ({
  page,
}) => {
  await fixture(page, 'unknown')
  await open(page)
  await checkSignedChannel(page)
  await expect(panel(page)).toContainText('<script>说明按纯文本展示</script>')
  await expect(panel(page).locator('script')).toHaveCount(0)
  await panel(page).getByRole('button', { name: '下载更新', exact: true }).click()
  await expect(panel(page)).toContainText('总大小未知')
  await panel(page).getByRole('button', { name: '取消下载', exact: true }).click()
  await expect(panel(page).getByRole('button', { name: '下载更新', exact: true })).toBeVisible()
  await panel(page).getByRole('button', { name: '下载更新', exact: true }).click()
  await expect(panel(page).getByRole('button', { name: '请求安装更新', exact: true })).toBeVisible()
  expect(await installCount(page)).toBe(0)
})

test('signature failure cannot install and built-in retry succeeds', async ({ page }) => {
  await fixture(page, 'signature', 'indeterminate')
  await open(page)
  await expect(panel(page)).toContainText('无法确定 GitHub')
  await expect(panel(page)).not.toContainText('未发现比当前版本更新')
  await expect(panel(page).getByRole('button', { name: '在 GitHub 查看此版本' })).toHaveCount(0)
  await checkSignedChannel(page)
  await panel(page).getByRole('button', { name: '下载更新', exact: true }).click()
  await expect(panel(page).getByRole('alert')).toContainText('签名')
  await expect(page.locator('[data-application-update-dot]')).toBeHidden()
  await expect(panel(page).getByRole('button', { name: '请求安装更新', exact: true })).toHaveCount(
    0,
  )
  await page.evaluate(() => {
    ;(window as unknown as { releaseFixture: { mode: string } }).releaseFixture.mode = 'valid'
  })
  await panel(page).getByRole('button', { name: '下载更新', exact: true }).click()
  await expect(panel(page).getByRole('button', { name: '请求安装更新', exact: true })).toBeVisible()
  await expect(page.locator('[data-application-update-dot]')).toBeHidden()
})

test('even a clean document requires trusted host confirmation; cancel keeps editor and no install', async ({
  page,
}) => {
  await fixture(page)
  await ready(page)
  await panel(page).getByRole('button', { name: '请求安装更新', exact: true }).click()
  await expect(page.locator('[data-close-confirm]')).toBeVisible()
  await expect(page.locator('.dialog-button[data-close-confirm-action="cancel"]')).toBeFocused()
  await expect(page.locator('[data-close-confirm-action="discard"]')).toBeHidden()
  expect(await installCount(page)).toBe(0)
  await page.keyboard.press('Tab')
  await expect(page.locator('[data-close-confirm-action="save"]')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-close-confirm]')).toBeHidden()
  await expect(panel(page).getByRole('button', { name: '请求安装更新', exact: true })).toBeFocused()
  expect(await installCount(page)).toBe(0)
})

for (const mode of ['source', 'live'])
  test(`built-in updates leave ${mode} editing/history and save functional`, async ({ page }) => {
    await fixture(page, 'valid', 'offline')
    await open(page)
    await expect(panel(page).getByRole('alert')).toContainText('无法检查 GitHub')
    await page.keyboard.press('Escape')
    await page.keyboard.press(mode === 'source' ? 'Control+1' : 'Control+2')
    await page.locator('.milkup-editor').click()
    await page.keyboard.type('preserve document')
    await page.keyboard.press('Control+z')
    await page.keyboard.press('Control+Shift+z')
    await page.keyboard.press('Control+s')
    await expect(page.locator('.milkup-editor')).toContainText('preserve document')
    await expect(page.locator('[data-save-dot]')).not.toHaveClass(/is-dirty/)
  })

for (const theme of ['light', 'dark'])
  for (const width of [1100, 760])
    test(`About updates ${theme} ${width} has keyboard-accessible controls`, async ({ page }) => {
      await page.setViewportSize({ width, height: width === 760 ? 520 : 760 })
      await page.addInitScript(
        (theme) =>
          localStorage.setItem('milkup.desktop.appearance.v1', JSON.stringify({ theme, zoom: 1 })),
        theme,
      )
      await fixture(page)
      await ready(page)
      const install = panel(page).getByRole('button', { name: '请求安装更新', exact: true })
      await install.focus()
      await expect(install).toBeFocused()
      await page.keyboard.press('Shift+Tab')
      await expect(
        panel(page).getByRole('button', { name: '清除已下载更新', exact: true }),
      ).toBeFocused()
      await page.screenshot({ path: test.info().outputPath(`about-update-${theme}-${width}.png`) })
    })

for (const mode of ['source', 'live']) {
  test(`windowed ${mode} built-in install guard saves complete Unicode data before installer failure`, async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const history: unknown[] = []
      const snapshot = (event: Event) => {
        if (history.length >= 80) return
        const target = event.target as HTMLElement | null
        history.push({
          type: event.type,
          key: (event as KeyboardEvent).key,
          data: (event as InputEvent).data,
          target: target?.className,
          loading: document.querySelector<HTMLElement>('#app')?.dataset.loading,
          mode: document.querySelector<HTMLElement>('.milkup-source-document-view')?.dataset.mode,
          editable: document.querySelector<HTMLElement>('.milkup-source-document-view')?.dataset
            .editable,
          version: document.querySelector('[data-stat="version"]')?.textContent,
          inputReadonly:
            document.querySelector<HTMLTextAreaElement>('.milkup-input-proxy')?.readOnly,
          inputDisabled:
            document.querySelector<HTMLTextAreaElement>('.milkup-input-proxy')?.disabled,
        })
      }
      document.addEventListener('keydown', snapshot, true)
      document.addEventListener('beforeinput', snapshot, true)
      document.addEventListener('input', snapshot, true)
      Object.assign(window, { updateInputDiagnostics: history })
    })
    await page.route(/\/src\/file-service\.ts(?:\?|$)/, async (route) => {
      const response = await route.fetch()
      const body = (await response.text()).replace(
        'function createDesktopFileService() {',
        `function createDesktopFileService() {
          const service = createMockFileService();
          const text = 'ORIGINAL 中文 👩🏽‍💻\\r\\n' + 'body line\\r\\n'.repeat(16000);
          window.updateOriginalText = text;
          service.getFileMetadata = async path => ({path,sizeBytes:text.length,readonly:false});
          service.openPath = async path => ({documentId:'update-windowed',file:{path},text,diskSnapshotHash:'initial'});
          const save = service.saveFile.bind(service);
          service.saveFile = async (session,text) => { window.updateSavedText = text; return save(session,text); };
          return service;`,
      )
      await route.fulfill({ response, body })
    })
    await fixture(page)
    await page.getByRole('button', { name: '菜单', exact: true }).click()
    await page.getByRole('button', { name: '打开', exact: true }).click()
    const sourceView = page.locator('.milkup-source-document-view')
    await expect(sourceView).toBeVisible()
    // The window DOM is committed before first paint releases the document input lock.
    await expect(page.locator('#app')).toHaveAttribute('data-loading', 'ready')
    await expect(sourceView).toHaveAttribute('data-editable', 'true')
    await page.keyboard.press(mode === 'source' ? 'Control+1' : 'Control+2')
    await expect(sourceView).toHaveAttribute('data-mode', mode)
    await page.locator('.milkup-input-proxy').focus()
    await expect(page.locator('.milkup-input-proxy')).toBeFocused()
    await page.keyboard.type('SAFE-')
    await expect(sourceView).toContainText('SAFE-ORIGINAL')
    await ready(page)
    await panel(page).getByRole('button', { name: '请求安装更新', exact: true }).click()
    await expect(page.locator('[data-close-confirm]')).toBeVisible()
    expect(await installCount(page)).toBe(0)
    await page.locator('[data-close-confirm-action="save"]').click()
    await expect.poll(() => installCount(page)).toBe(1)
    await expect(panel(page).getByRole('alert')).toContainText('测试安装器失败')
    await expect(panel(page).getByRole('button', { name: '下载更新', exact: true })).toBeFocused()
    const savedDiagnostics = await page.evaluate(() => {
      const state = window as unknown as {
        updateSavedText: string
        updateOriginalText: string
        updateInputDiagnostics: unknown[]
      }
      const expected = 'SAFE-' + state.updateOriginalText
      const saved = state.updateSavedText ?? ''
      let firstDifference = 0
      while (
        firstDifference < Math.min(saved.length, expected.length) &&
        saved[firstDifference] === expected[firstDifference]
      )
        firstDifference++
      return {
        equal: saved === expected,
        originalLength: state.updateOriginalText.length,
        savedLength: saved.length,
        expectedLength: expected.length,
        savedPrefix: saved.slice(0, 80),
        expectedPrefix: expected.slice(0, 80),
        firstDifference,
        savedContext: saved.slice(Math.max(0, firstDifference - 20), firstDifference + 40),
        expectedContext: expected.slice(Math.max(0, firstDifference - 20), firstDifference + 40),
        safeAt: saved.indexOf('SAFE-'),
        mode: document.querySelector<HTMLElement>('.milkup-source-document-view')?.dataset.mode,
        loading: document.querySelector<HTMLElement>('#app')?.dataset.loading,
        version: document.querySelector('[data-stat="version"]')?.textContent,
        inputHistory: state.updateInputDiagnostics,
      }
    })
    await test.info().attach('windowed-save-diagnostics', {
      body: JSON.stringify(savedDiagnostics, null, 2),
      contentType: 'application/json',
    })
    expect(savedDiagnostics.equal, JSON.stringify(savedDiagnostics)).toBe(true)
    await page.keyboard.press('Escape')
    await page.locator('.milkup-input-proxy').focus()
    await page.keyboard.type('STILL-')
    await expect(page.locator('.milkup-source-document-view')).toContainText('STILL-')
  })
}

test('save failure prevents application installation and preserves editable draft', async ({
  page,
}) => {
  await page.route(/\/src\/file-service\.ts(?:\?|$)/, async (route) => {
    const response = await route.fetch()
    let body = await response.text()
    for (const method of ['saveFile', 'saveFileAs']) {
      const failure = `async ${method}(session, text) { throw Error("磁盘空间不足");`
      body = body.replace(`async ${method}(session, text) {`, failure)
      expect(body).toContain(failure)
    }
    await route.fulfill({ response, body })
  })
  await fixture(page)
  await page.locator('.milkup-editor').click()
  await page.keyboard.type('Never lose this')
  await ready(page)
  await panel(page).getByRole('button', { name: '请求安装更新', exact: true }).click()
  await page.locator('[data-close-confirm-action="save"]').click()
  await expect(page.locator('[data-transition-error]')).toContainText('磁盘空间不足')
  expect(await installCount(page)).toBe(0)
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-close-confirm]')).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(panel(page)).toBeHidden()
  await page.locator('.milkup-editor').click()
  await page.keyboard.press('Control+End')
  await page.keyboard.type('!')
  await expect(page.locator('.milkup-editor')).toContainText('Never lose this!')
})

test('background download completion does not steal document focus', async ({ page }) => {
  await fixture(page)
  await open(page)
  await checkSignedChannel(page)
  await panel(page).getByRole('button', { name: '下载更新', exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(panel(page)).toBeHidden()
  await page.locator('.milkup-editor').click()
  await page.keyboard.type('editing while download completes')
  await expect(
    panel(page).getByRole('button', { name: '请求安装更新', exact: true, includeHidden: true }),
  ).toHaveCount(1)
  await expect(page.locator('.milkup-input-proxy')).toBeFocused()
  await page.getByRole('button', { name: '菜单', exact: true }).click()
  await page.locator('[data-menu-section="about"]').click()
  await expect(panel(page).getByRole('button', { name: '请求安装更新', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('.milkup-editor')).toContainText('editing while download completes')
  expect(await installCount(page)).toBe(0)
})
