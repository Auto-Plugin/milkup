export type MermaidRenderMode = 'source' | 'preview' | 'live'

// Compatibility for callers of the former settings API. No instance reads or
// writes a desktop preference. The editor owns each fence's actual mode.
export const mermaidRenderSettingsKey = 'milkup.desktop.plugins.milkup.diagrams.render-mode.v1'

export function isMermaidRenderMode(value: unknown): value is MermaidRenderMode {
  return value === 'source' || value === 'preview' || value === 'live'
}

export function createMermaidRenderSettings(_storage?: Pick<Storage, 'getItem' | 'setItem'>) {
  let mode: MermaidRenderMode = 'live'
  return {
    get: () => mode,
    set(value: MermaidRenderMode): void {
      if (!isMermaidRenderMode(value)) throw new Error('无效的 Mermaid 显示方式')
      mode = value
    },
  }
}

// The plugin detail renderer still calls this hook. Fence controls belong to the editor.
export function renderMermaidRenderSettings(_mode: MermaidRenderMode): string {
  return ''
}
