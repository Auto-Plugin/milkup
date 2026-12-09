import type { Change, ChangeSet } from '@milkup/core'

/** A new live row autoformats on "- ". Other Markdown bullets still render when opened. */
export function isLiteralBulletMarker(
  text: string,
  from: number,
  typed?: ReadonlySet<number>,
): boolean {
  if (/^[ \t]*[-+*]$/u.test(text)) return true
  if (!typed?.size) return false
  const prefix = /^([ \t]*)(?:[+*][ \t]|-\t)/u.exec(text)
  return !!prefix && typed.has(from + prefix[1]!.length)
}

/** Capture the bullet's source offset only when input creates an alternate prefix. */
export function typedListMarker(
  line: { from: number; text: string },
  change: Change,
): number | undefined {
  const { from, to, insert } = change
  if (!/^[-*+ \t]$/u.test(insert) || to > line.from + line.text.length) return undefined
  const before = line.text.slice(0, from - line.from)
  const next = line.text[to - line.from]
  const existingSeparator = next === ' ' || next === '\t'
  if (insert === '-' || insert === '*' || insert === '+') {
    const alternate = insert === '-' ? next === '\t' : existingSeparator
    return alternate && /^[ \t]*$/u.test(before) ? from : undefined
  }
  if (
    (insert === ' ' || insert === '\t') &&
    /^[ \t]*[-*+]$/u.test(before) &&
    (insert === '\t' || !before.endsWith('-')) &&
    !existingSeparator
  )
    return from - 1
  return undefined
}

export function mapTypedListMarkers(
  markers: ReadonlySet<number>,
  changes: ChangeSet,
  added?: number,
): ReadonlySet<number> {
  if (!markers.size) return added === undefined ? markers : new Set([added])
  // Most typing is after the last literal marker. Reuse its snapshot for undo
  // history when neither the positions nor membership changed.
  if (added === undefined) {
    const first = changes.changes[0]
    if (!first) return markers
    let needsMapping = false
    for (const pos of markers) {
      if (pos >= first.from) {
        needsMapping = true
        break
      }
    }
    if (!needsMapping) return markers
  }
  const mapped = new Set<number>()
  for (const pos of markers) {
    if (!changes.changes.some((change) => change.from <= pos && pos < change.to))
      mapped.add(changes.mapPosition(pos))
  }
  if (added !== undefined) mapped.add(added)
  return mapped
}

export function listEditingPrefix(
  line: { text: string; from: number },
  typed: ReadonlySet<number>,
): RegExpExecArray | null {
  if (isLiteralBulletMarker(line.text, line.from, typed)) return null
  return /^([ \t]*)(?:[-+*]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/u.exec(line.text)
}

/** GFM permits a complete checkbox at EOL. Text adjacent to ']' stays literal. */
export function presentedTaskMarkerLength(text: string): number | undefined {
  return /^[ \t]*\[[ xX]\](?:[ \t]+|$)/u.exec(text)?.[0].length
}
