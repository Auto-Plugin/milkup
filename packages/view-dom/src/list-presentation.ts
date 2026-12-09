/** Live list input starts with a hyphen and an ASCII space. Read-only Markdown
 * keeps CommonMark's other bullet delimiters. */
export function isLiteralBulletMarker(line: string, editing: boolean): boolean {
  return /^[ \t]*[-+*]$/u.test(line) || (editing && /^[ \t]*(?:[+*][ \t]|-\t)/u.test(line))
}

/** GFM permits a complete checkbox at EOL. Text adjacent to ']' stays literal. */
export function presentedTaskMarkerLength(text: string): number | undefined {
  return /^[ \t]*\[[ xX]\](?:[ \t]+|$)/u.exec(text)?.[0].length
}
