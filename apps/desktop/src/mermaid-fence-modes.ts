import { ChangeSet } from '@milkup/core'
import type { MermaidFencePresentation } from './document-presentation-service'
import type { MermaidRenderMode } from './mermaid-render-settings'

type Revision = Pick<MermaidFencePresentation, 'documentId' | 'version'>
type Entry = Pick<MermaidFencePresentation, 'from' | 'to'> & { readonly mode: MermaidRenderMode }

function sameRevision(a: Revision | undefined, b: Revision): boolean {
  return a?.documentId === b.documentId && a.version === b.version
}

function rangeKey(from: number, to: number): string {
  return `${from}:${to}`
}

/** A view preference, never Markdown or plugin data. Reuse only a trusted,
 * complete new fence with matching boundaries; unproved revisions reset. */
export function createMermaidFenceModes() {
  let revision: Revision | undefined
  let entries = new Map<string, Entry>()
  function reset(next?: Revision): void {
    revision = next && { documentId: next.documentId, version: next.version }
    entries.clear()
  }
  return {
    reset,
    synchronize(next: Revision): void {
      if (!sameRevision(revision, next)) reset(next)
    },
    get(block: MermaidFencePresentation): MermaidRenderMode | undefined {
      return sameRevision(revision, block)
        ? entries.get(rangeKey(block.from, block.to))?.mode
        : undefined
    },
    set(block: MermaidFencePresentation, mode: MermaidRenderMode): boolean {
      if (
        !sameRevision(revision, block) ||
        !Number.isSafeInteger(block.from) ||
        !Number.isSafeInteger(block.to) ||
        block.from < 0 ||
        block.to <= block.from
      )
        return false
      const key = rangeKey(block.from, block.to)
      if ((entries.get(key)?.mode ?? 'live') === mode) return false
      entries.delete(key)
      if (mode !== 'live') {
        entries.set(key, { from: block.from, to: block.to, mode })
      }
      return true
    },
    advance(previous: Revision, next: Revision, changes: ChangeSet | undefined): void {
      if (sameRevision(previous, next) && sameRevision(revision, previous)) return
      if (
        !sameRevision(revision, previous) ||
        previous.documentId !== next.documentId ||
        next.version <= previous.version ||
        !changes?.changes.some((step) => step.from !== step.to || step.insert.length !== 0)
      ) {
        reset(next)
        return
      }
      const mapped = new Map<string, Entry>()
      const collisions = new Set<string>()
      for (const entry of entries.values()) {
        const destroysBoundary = changes.changes.some(
          ({ from, to }) =>
            to > from &&
            ((from <= entry.from && to > entry.from) || (from < entry.to && to >= entry.to)),
        )
        if (destroysBoundary) continue
        const from = changes.mapPosition(entry.from, 1)
        const to = changes.mapPosition(entry.to, -1)
        if (to <= from) continue
        const key = rangeKey(from, to)
        if (mapped.has(key)) {
          mapped.delete(key)
          collisions.add(key)
        }
        if (!collisions.has(key)) mapped.set(key, { from, to, mode: entry.mode })
      }
      revision = { documentId: next.documentId, version: next.version }
      entries = mapped
    },
  }
}
