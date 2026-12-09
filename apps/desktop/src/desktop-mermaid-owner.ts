// Keep native selection fail-closed: a native host must never retry a rejected
// boundary as a generic browser. Linux uses the existing isolated WebKit
// renderer; the Mermaid engine remains the pinned frontend JavaScript there.
import { createFrontendMermaidOwner, type FrontendMermaidOwner } from './frontend-mermaid-service'
import { createPrivateMermaidOwner, mermaidDiagramDiagnostic } from './private-mermaid-service'

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>

export function createDesktopMermaidOwner({
  native,
  platform,
  invoke,
}: {
  readonly native: boolean
  readonly platform: 'windows' | 'linux' | 'macos' | 'other'
  readonly invoke: Invoke
}): FrontendMermaidOwner {
  const owner: FrontendMermaidOwner =
    native && platform === 'linux'
      ? createPrivateMermaidOwner(invoke)
      : createFrontendMermaidOwner(native ? { nativeGuard: invoke } : {})

  // A syntax error depends on the diagram, not the caret or neighbouring plugins.
  // Keep only bounded, renderer-originated diagnostics in this activation.
  let scope = ''
  const errors = new Map<string, unknown>()
  return {
    ...owner,
    async render(request, options) {
      const revision = JSON.stringify([request.documentId, request.version, request.theme, request.width])
      if (revision !== scope) {
        scope = revision
        errors.clear()
      }
      options.signal?.throwIfAborted()
      if (errors.has(request.source)) throw errors.get(request.source)
      try {
        return await owner.render(request, options)
      } catch (error) {
        if (revision === scope && !options.signal?.aborted && mermaidDiagramDiagnostic(error)) {
          if (errors.size >= 32) errors.delete(errors.keys().next().value!)
          errors.set(request.source, error)
        }
        throw error
      }
    },
    retire(options) {
      scope = ''
      errors.clear()
      return owner.retire(options)
    },
  }
}
