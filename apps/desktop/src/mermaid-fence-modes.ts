import type { ChangeSet, EditorState, HistoryEntry } from '@milkup/core'
import type { MermaidFencePresentation } from './document-presentation-service'
import type { MermaidRenderMode } from './mermaid-render-settings'

type Revision = Pick<MermaidFencePresentation, 'documentId' | 'version'>
type Entry = Pick<MermaidFencePresentation, 'from' | 'to'> & { readonly mode: MermaidRenderMode }
type Span = { from: number; to: number; inserted: number }
interface Step {
  spans: readonly Span[]
  previous?: Step
}

function sameRevision(a: Revision | undefined, b: Revision): boolean {
  return a?.documentId === b.documentId && a.version === b.version
}

function rangeKey(from: number, to: number): string {
  return `${from}:${to}`
}

// Changes are sorted in the original coordinate space. For undo, the span
// removed by each inverse edit starts after all preceding forward deltas.
function mapFence(entry: Entry, spans: readonly Span[], undo: boolean): Entry | undefined {
  let offset = 0
  let { from, to } = entry
  for (const span of spans) {
    const start = undo ? span.from + offset : span.from
    const end = undo ? start + span.inserted : span.to
    if (start >= entry.to) break
    const delta = span.inserted - (span.to - span.from)
    offset += delta
    const shift = undo ? -delta : delta
    if (end <= entry.from) from += shift
    else if (start <= entry.from || end >= entry.to) return
    to += shift
  }
  return to > from ? { from, to, mode: entry.mode } : undefined
}

/** A view preference, never Markdown or plugin data. Reuse only a trusted,
 * complete new fence with matching boundaries; unproved revisions reset. */
export function createMermaidFenceModes() {
  let revision: Revision | undefined
  let entries = new Map<string, Entry>()
  // Only retain coordinates, never document text or mode snapshots. The editor
  // owns history lifetimes and may replace its top entry when typing merges.
  let history = new WeakMap<HistoryEntry, Step>()
  function reset(next?: Revision): void {
    revision = next && { documentId: next.documentId, version: next.version }
    entries.clear()
    history = new WeakMap()
  }
  function remap(spans: readonly Span[], undo: boolean): void {
    if (!entries.size) return
    const mapped = new Map<string, Entry>()
    const collisions = new Set<string>()
    for (const entry of entries.values()) {
      const target = mapFence(entry, spans, undo)
      if (!target) continue
      const key = rangeKey(target.from, target.to)
      if (mapped.has(key)) {
        mapped.delete(key)
        collisions.add(key)
      }
      if (!collisions.has(key)) mapped.set(key, target)
    }
    entries = mapped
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
    advance(
      previous: Revision,
      next: Revision,
      changes: ChangeSet | undefined,
      memory?: { before: EditorState; after: EditorState },
    ): void {
      if (sameRevision(previous, next) && sameRevision(revision, previous)) return
      if (
        !sameRevision(revision, previous) ||
        previous.documentId !== next.documentId ||
        next.version <= previous.version ||
        (memory && next.version !== previous.version + 1) ||
        !changes?.changes.some((step) => step.from !== step.to || step.insert.length !== 0)
      ) {
        reset(next)
        return
      }
      const spans = changes.changes.map(({ from, to, insert }) => ({
        from,
        to,
        inserted: insert.length,
      }))
      if (memory) {
        const { before, after } = memory
        const entry = after.history.undoStack.at(-1)
        if (entry && entry.afterDoc === after.doc) {
          if (entry.beforeDoc === before.doc) history.set(entry, { spans })
          else {
            const last = before.history.undoStack.at(-1)
            const prior = last && history.get(last)
            if (prior && last?.afterDoc === before.doc && last.beforeDoc === entry.beforeDoc)
              history.set(entry, { spans, previous: prior })
          }
        }
      }
      remap(spans, false)
      revision = { documentId: next.documentId, version: next.version }
    },
    advanceHistory(
      previous: Revision,
      next: Revision,
      before: EditorState,
      after: EditorState,
      direction: 'undo' | 'redo',
    ): void {
      const undo = direction === 'undo'
      const entry = (undo ? before.history.undoStack : before.history.redoStack).at(-1)
      const moved = (undo ? after.history.redoStack : after.history.undoStack).at(-1)
      const latest = entry && history.get(entry)
      if (
        !sameRevision(revision, previous) ||
        previous.documentId !== next.documentId ||
        next.version !== previous.version + 1 ||
        !entry ||
        !latest ||
        entry !== moved ||
        (undo ? entry.afterDoc : entry.beforeDoc) !== before.doc ||
        (undo ? entry.beforeDoc : entry.afterDoc) !== after.doc
      ) {
        reset(next)
        return
      }
      const steps: Step[] = []
      for (let step: Step | undefined = latest; step; step = step.previous) steps.push(step)
      if (!undo) steps.reverse()
      for (const step of steps) remap(step.spans, undo)
      revision = { documentId: next.documentId, version: next.version }
    },
  }
}
