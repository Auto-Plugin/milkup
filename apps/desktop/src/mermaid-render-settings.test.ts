import { describe, expect, it, vi } from 'vitest'
import { createMermaidFenceModes } from './mermaid-fence-modes'
import {
  createMermaidRenderSettings,
  mermaidRenderSettingsKey,
  renderMermaidRenderSettings,
} from './mermaid-render-settings'

describe('Mermaid plugin render settings', () => {
  it('defaults to mixed mode and ignores invalid legacy values', () => {
    expect(createMermaidRenderSettings().get()).toBe('live')
    expect(createMermaidRenderSettings({ getItem: () => 'invalid', setItem() {} }).get()).toBe(
      'live',
    )
  })
  it('keeps compatibility values local to each instance and preserves legacy storage', () => {
    const values = new Map([[mermaidRenderSettingsKey, 'preview']])
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value)
      },
    }
    const settings = createMermaidRenderSettings(storage)
    for (const mode of ['source', 'preview', 'live'] as const) {
      settings.set(mode)
      expect(settings.get()).toBe(mode)
      expect(createMermaidRenderSettings(storage).get()).toBe('live')
    }
    expect([...values]).toEqual([[mermaidRenderSettingsKey, 'preview']])
  })
  it('supports local mode changes when preference storage is unavailable', () => {
    const storage = {
      getItem: vi.fn(() => {
        throw new Error('denied')
      }),
      setItem: vi.fn(() => {
        throw new Error('full')
      }),
    }
    const settings = createMermaidRenderSettings(storage)
    expect(settings.get()).toBe('live')
    settings.set('source')
    expect(settings.get()).toBe('source')
    expect(storage.getItem).not.toHaveBeenCalled()
    expect(storage.setItem).not.toHaveBeenCalled()
  })
  it('rejects invalid runtime values', () => {
    const settings = createMermaidRenderSettings()
    expect(() => settings.set('invalid' as 'source')).toThrow()
    expect(settings.get()).toBe('live')
  })
  it.each(['source', 'preview', 'live'] as const)(
    'leaves the plugin details settings slot empty for legacy mode %s',
    (mode) => {
      expect(renderMermaidRenderSettings(mode)).toBe('')
    },
  )
  it('keeps the chosen mode on its own fence in the active document', () => {
    const modes = createMermaidFenceModes()
    const first = { documentId: 'doc', version: 1, from: 0, to: 20 }
    const second = { ...first, from: 30, to: 50 }
    modes.synchronize(first)
    expect(modes.set(first, 'source')).toBe(true)
    expect(modes.get(second)).toBeUndefined()
    expect(modes.set(second, 'preview')).toBe(true)
    expect(modes.get(first)).toBe('source')
    expect(modes.get(second)).toBe('preview')
    expect(modes.set(first, 'live')).toBe(true)
    expect(modes.get(first)).toBeUndefined()
    expect(modes.get(second)).toBe('preview')
  })
})
