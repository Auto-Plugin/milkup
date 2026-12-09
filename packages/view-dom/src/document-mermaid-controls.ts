import type { DocumentPngFenceContext, DocumentPngPresentationMode } from './document-presentation'

interface VisibleFence {
  readonly context: DocumentPngFenceContext
  readonly line: HTMLElement
  readonly lineNumber: number
  readonly mode: DocumentPngPresentationMode
  readonly error?: string
}

interface FenceControl {
  group: HTMLDivElement
  select: HTMLSelectElement
  error: HTMLDetailsElement
  message: HTMLPreElement
  fence: VisibleFence
}

/** The controls are siblings of the Markdown content, never copied or saved as source. */
export class DocumentMermaidControls {
  private layer: HTMLDivElement | undefined
  private readonly controls = new Map<string, FenceControl>()

  constructor(
    private readonly editor: HTMLElement,
    private readonly onChange: (
      context: DocumentPngFenceContext,
      mode: DocumentPngPresentationMode,
    ) => void,
  ) {}

  clear(): void {
    this.layer?.remove()
    this.layer = undefined
    this.controls.clear()
  }

  update(fences: readonly VisibleFence[]): void {
    if (!fences.length) {
      this.clear()
      return
    }
    const doc = this.editor.ownerDocument
    if (!this.layer) {
      this.layer = doc.createElement('div')
      this.layer.className = 'milkup-mermaid-fence-controls'
      this.layer.contentEditable = 'false'
      this.editor.append(this.layer)
    }
    const live = new Set<string>()
    for (const fence of fences) {
      const key = `${fence.context.from}:${fence.context.to}`
      live.add(key)
      let control = this.controls.get(key)
      if (!control) {
        const select = doc.createElement('select')
        select.className = 'milkup-mermaid-fence-mode'
        select.dataset.mermaidFenceMode = ''
        for (const [mode, label] of [
          ['source', '源码'],
          ['preview', '渲染'],
          ['live', '混合'],
        ] as const) {
          const option = doc.createElement('option')
          option.value = mode
          option.textContent = label
          select.append(option)
        }
        const group = doc.createElement('div')
        group.className = 'milkup-mermaid-fence-toolbar'
        const error = doc.createElement('details')
        error.className = 'milkup-mermaid-fence-error'
        const summary = doc.createElement('summary')
        summary.textContent = '渲染错误'
        const message = doc.createElement('pre')
        error.append(summary, message)
        group.append(error, select)
        control = { group, select, error, message, fence }
        this.controls.set(key, control)
        select.addEventListener('change', () => {
          const current = this.controls.get(key)
          const next = select.value
          if (current?.select !== select || !select.isConnected) return
          if (next === 'source' || next === 'preview' || next === 'live')
            this.onChange(current.fence.context, next)
        })
        for (const event of ['keydown', 'keyup', 'pointerdown', 'mousedown', 'click'])
          group.addEventListener(event, (e) => e.stopPropagation())
        this.layer.append(group)
      }
      control.fence = fence
      control.select.value = fence.mode
      control.error.hidden = !fence.error
      if (control.message.textContent !== (fence.error ?? '')) {
        control.message.textContent = fence.error ?? ''
        control.error.open = false
      }
      control.select.setAttribute('aria-label', `第 ${fence.lineNumber} 行 Mermaid 显示方式`)
    }
    for (const [key, control] of this.controls) {
      if (live.has(key)) continue
      control.group.remove()
      this.controls.delete(key)
    }
    this.position()
  }

  position(): void {
    if (!this.controls.size) return
    const layerTop = this.layer!.getBoundingClientRect().top
    for (const { group, fence } of this.controls.values()) {
      const top = fence.line.getBoundingClientRect().top - layerTop
      group.style.top = `${top}px`
    }
  }
}
