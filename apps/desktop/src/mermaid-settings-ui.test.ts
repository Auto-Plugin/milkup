// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  renderDesktopPluginManagerElement,
  revealDesktopPluginDetails,
} from './desktop-plugin-manager-ui'
import type { DesktopPluginManagerState } from './desktop-plugin-manager'

const state: DesktopPluginManagerState = {
  records: [
    {
      manifest: { id: 'milkup.diagrams', name: 'Diagrams', version: '1.3.0', main: './plugin.js' },
      manifestPath: '/plugin.json',
      rootPath: '/plugins',
      sourcePath: '/plugin.zip',
      state: 'installed',
      enabled: true,
      installedAt: 1,
      updatedAt: 1,
      trust: 'development',
      dataRoot: '/data',
      storageRoot: '/storage',
      approvals: { hosts: [], permissions: [] },
      errors: [],
    },
  ],
  contributions: {
    commands: [],
    ui: [],
    keymaps: [],
    renderers: [],
    markdownSyntax: [],
    importers: [],
    documentTypes: [],
  },
  auditCount: 0,
  auditRecords: [],
  installFailures: [],
  mermaidRenderMode: 'live',
}

describe('Mermaid settings detail navigation', () => {
  it('keeps focus and detail navigation stable as legacy mode values change', () => {
    document.body.innerHTML = '<div id="manager"></div>'
    const target = document.getElementById('manager')!
    const modeControl = '[data-mermaid-render-mode], [data-mermaid-fence-mode]'
    const detailsButton = '[data-plugin-action="details"][data-plugin-id="milkup.diagrams"]'
    renderDesktopPluginManagerElement(target, state)
    expect(target.querySelector(detailsButton)).not.toBeNull()
    expect(target.querySelector(modeControl)).toBeNull()

    expect(revealDesktopPluginDetails(target, 'milkup.diagrams', 'details')).toBe(true)
    const heading = target.querySelector('#plugin-detail-title')!
    expect(heading.textContent).toBe('Diagrams')
    expect(document.activeElement).toBe(heading)
    const back = target.querySelector<HTMLButtonElement>('[data-plugin-action="back"]')!
    back.focus()
    for (const mermaidRenderMode of ['live', 'source', 'preview'] as const) {
      renderDesktopPluginManagerElement(target, { ...state, mermaidRenderMode })
      expect(target.querySelector('#plugin-detail-title')?.textContent).toBe('Diagrams')
      expect(target.querySelector(modeControl)).toBeNull()
      expect(document.activeElement).toBe(target.querySelector('[data-plugin-action="back"]'))
    }

    target.querySelector<HTMLButtonElement>('[data-plugin-action="back"]')!.click()
    expect(target.querySelector('#plugin-detail-title')).toBeNull()
    expect(target.querySelector(modeControl)).toBeNull()
    expect(document.activeElement).toBe(target.querySelector(detailsButton))
    expect(revealDesktopPluginDetails(target, 'milkup.diagrams', 'details')).toBe(true)
    expect(target.querySelector(modeControl)).toBeNull()
    expect(document.activeElement).toBe(target.querySelector('#plugin-detail-title'))
  })
})
