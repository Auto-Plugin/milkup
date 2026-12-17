import { createNode, type SourceRange, type SyntaxNode } from '../cst/node'

export function parseInline(source: string, from = 0, to = source.length): readonly SyntaxNode[] {
  if (to <= from) {
    return []
  }

  const nodes: SyntaxNode[] = []
  let pos = from

  while (pos < to) {
    const parsed =
      parseHardBreak(source, pos, to) ??
      parseEscape(source, pos, to) ??
      parseCodeSpan(source, pos, to) ??
      parseImage(source, pos, to) ??
      parseLink(source, pos, to) ??
      parseAutolink(source, pos, to) ??
      parseStrikethrough(source, pos, to) ??
      parseStrong(source, pos, to) ??
      parseEmphasis(source, pos, to)

    if (parsed) {
      nodes.push(parsed.node)
      pos = parsed.next
      continue
    }

    const textEnd = findNextSpecial(source, pos + 1, to)
    nodes.push(createTextNode(source, pos, textEnd))
    pos = textEnd
  }

  return Object.freeze(nodes)
}

export function parseInlineText(
  source: string,
  from = 0,
  to = source.length,
): readonly SyntaxNode[] {
  if (to <= from) {
    return []
  }

  return Object.freeze([createTextNode(source, from, to)])
}

interface InlineParseResult {
  readonly node: SyntaxNode
  readonly next: number
}

function parseEscape(source: string, pos: number, to: number): InlineParseResult | undefined {
  if (source[pos] !== '\\' || pos + 1 >= to) {
    return undefined
  }

  return {
    node: createNode({
      type: 'escape',
      from: pos,
      to: pos + 2,
      status: 'valid',
      markerRanges: [{ from: pos, to: pos + 1 }],
      contentRanges: [{ from: pos + 1, to: pos + 2 }],
      data: { value: source.slice(pos + 1, pos + 2) },
    }),
    next: pos + 2,
  }
}

function parseHardBreak(source: string, pos: number, to: number): InlineParseResult | undefined {
  const html = source[pos] === '<' ? /^<br[ \t]*\/?>/i.exec(source.slice(pos, to))?.[0] : undefined
  if (html)
    return {
      node: createNode({
        type: 'hardBreak',
        from: pos,
        to: pos + html.length,
        status: 'valid',
        markerRanges: [{ from: pos, to: pos + html.length }],
        data: { kind: 'html' },
      }),
      next: pos + html.length,
    }
  if (pos + 2 < to && source[pos] === ' ' && source[pos + 1] === ' ' && source[pos + 2] === '\n') {
    return {
      node: createNode({
        type: 'hardBreak',
        from: pos,
        to: pos + 3,
        status: 'valid',
        markerRanges: [{ from: pos, to: pos + 2 }],
        data: { kind: 'spaces' },
      }),
      next: pos + 3,
    }
  }

  if (pos + 1 < to && source[pos] === '\\' && source[pos + 1] === '\n') {
    return {
      node: createNode({
        type: 'hardBreak',
        from: pos,
        to: pos + 2,
        status: 'valid',
        markerRanges: [{ from: pos, to: pos + 1 }],
        data: { kind: 'backslash' },
      }),
      next: pos + 2,
    }
  }

  return undefined
}

function parseCodeSpan(source: string, pos: number, to: number): InlineParseResult | undefined {
  if (source[pos] !== '`') {
    return undefined
  }

  const markerTo = consumeRun(source, pos, to, '`')
  const markerLength = markerTo - pos
  const closing = findClosingRun(source, markerTo, to, '`', markerLength)

  if (closing === -1) {
    return {
      node: createNode({
        type: 'inlineCode',
        from: pos,
        to,
        status: 'incomplete',
        markerRanges: [{ from: pos, to: markerTo }],
        contentRanges: [{ from: markerTo, to }],
      }),
      next: to,
    }
  }

  return {
    node: createNode({
      type: 'inlineCode',
      from: pos,
      to: closing + markerLength,
      status: 'valid',
      markerRanges: [
        { from: pos, to: markerTo },
        { from: closing, to: closing + markerLength },
      ],
      contentRanges: [{ from: markerTo, to: closing }],
      data: { value: source.slice(markerTo, closing) },
    }),
    next: closing + markerLength,
  }
}

function parseImage(source: string, pos: number, to: number): InlineParseResult | undefined {
  if (pos + 1 >= to || source[pos] !== '!' || source[pos + 1] !== '[') {
    return undefined
  }

  return parseLinkLike(source, pos, to, true)
}

function parseLink(source: string, pos: number, to: number): InlineParseResult | undefined {
  if (source[pos] !== '[') {
    return undefined
  }

  return parseLinkLike(source, pos, to, false)
}

function skipLinkWhitespace(source: string, pos: number, to: number): number {
  while (pos < to && /[ \t\r\n]/.test(source[pos]!)) pos++
  return pos
}

/** Return the closing delimiter, keeping escape pairs and nested parentheses intact. */
function linkDelimiterEnd(source: string, open: number, to: number): number {
  const opener = source[open]!
  const closer = opener === '<' ? '>' : opener === '(' ? ')' : opener
  let depth = 1
  for (let i = open + 1; i < to; i++) {
    if (source[i] === '\\') i++
    else if (source[i] === closer && --depth === 0) return i
    else if (opener === '(' && source[i] === '(') depth++
    else if (opener === '<' && /[<\r\n]/.test(source[i]!)) return -1
  }
  return -1
}

interface LinkTarget extends SourceRange {
  readonly close: number
  readonly title?: SourceRange
}

/** Keep raw content ranges separate from the URL and title used by consumers. */
function scanLinkTarget(source: string, from: number, to: number): LinkTarget | undefined {
  const start = skipLinkWhitespace(source, from, to)
  if (start >= to) return undefined
  const angled = source[start] === '<'
  const urlStart = angled ? start + 1 : start
  const angleEnd = angled ? linkDelimiterEnd(source, start, to) : -1
  if (angled && angleEnd < 0) return undefined
  let i = angled ? angleEnd + 1 : start

  while (i < to) {
    const end = i
    i = skipLinkWhitespace(source, i, to)
    if (i >= to) return undefined
    const char = source[i]
    if (char === ')') return { from: urlStart, to: angled ? angleEnd : end, close: i }
    if (i > end && (char === '"' || char === "'" || char === '(')) {
      const titleEnd = linkDelimiterEnd(source, i, to)
      if (titleEnd < 0) return undefined
      const close = skipLinkWhitespace(source, titleEnd + 1, to)
      if (close < to && source[close] === ')')
        return {
          from: urlStart,
          to: angled ? angleEnd : end,
          title: { from: i + 1, to: titleEnd },
          close,
        }
      // A parenthesized portion of a filename may follow a space, e.g. a (1).png.
      if (angled || char !== '(') return undefined
      i = titleEnd + 1
      continue
    }
    if (angled) return undefined
    if (char === '(') {
      const close = linkDelimiterEnd(source, i, to)
      if (close < 0) return undefined
      i = close + 1
    } else if (char === '\\') i += 2
    else {
      // Skip the ordinary URL bytes in one bounded search, including long data URLs.
      const offset = source.slice(i, to).search(/[()\\ \t\r\n]/)
      if (offset < 0) return undefined
      i += offset
    }
  }
  return undefined
}

function linkValue(source: string, range: SourceRange): string {
  return source
    .slice(range.from, range.to)
    .replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])/g, '$1')
}

/** Bound work on runs of unmatched brackets. Links may contain images but not other links. */
function findLabelEnd(
  source: string,
  from: number,
  to: number,
  image: boolean,
): number | undefined {
  const nestedImages: boolean[] = []
  for (let i = from; i < to; i++) {
    if (source[i] === '\\') i++
    else if (source[i] === '`') {
      const end = consumeRun(source, i, to, '`')
      const closing = findClosingRun(source, end, to, '`', end - i)
      i = closing < 0 ? end - 1 : closing + (end - i) - 1
    } else if (source[i] === '[' || (source[i] === '!' && i + 1 < to && source[i + 1] === '[')) {
      if (nestedImages.length >= 32) return undefined
      const nestedImage = source[i] === '!'
      nestedImages.push(nestedImage)
      if (nestedImage) i++
    } else if (source[i] === ']') {
      if (!nestedImages.length) return i
      const nestedImage = nestedImages.pop()
      if (i + 1 < to && source[i + 1] === '(') {
        if (!image && !nestedImage) return undefined
        const target = scanLinkTarget(source, i + 2, to)
        if (!target) return -1
        i = target.close
      }
    }
  }
  return -1
}

function parseLinkLike(
  source: string,
  pos: number,
  to: number,
  image: boolean,
): InlineParseResult | undefined {
  const labelOpen = image ? pos + 1 : pos
  const labelStart = labelOpen + 1
  const labelClose = findLabelEnd(source, labelStart, to, image)
  if (labelClose === undefined) return undefined
  const initialMarkerRanges = image
    ? [
        { from: pos, to: pos + 1 },
        { from: labelOpen, to: labelOpen + 1 },
      ]
    : [{ from: labelOpen, to: labelOpen + 1 }]

  if (labelClose === -1 || labelClose >= to) {
    return {
      node: createNode({
        type: image ? 'image' : 'link',
        from: pos,
        to,
        status: 'incomplete',
        markerRanges: initialMarkerRanges,
        contentRanges: [{ from: labelStart, to }],
      }),
      next: to,
    }
  }

  const destinationOpen = labelClose + 1

  if (source[destinationOpen] !== '(' || destinationOpen >= to) {
    return undefined
  }

  const destinationStart = destinationOpen + 1
  const target = scanLinkTarget(source, destinationStart, to)
  const markerRanges = [
    ...initialMarkerRanges,
    { from: labelClose, to: labelClose + 1 },
    { from: destinationOpen, to: destinationOpen + 1 },
  ]

  if (!target) {
    return {
      node: createNode({
        type: image ? 'image' : 'link',
        from: pos,
        to,
        status: 'incomplete',
        markerRanges,
        contentRanges: [
          { from: labelStart, to: labelClose },
          { from: destinationStart, to },
        ],
        children: image ? [] : parseInline(source, labelStart, labelClose),
      }),
      next: to,
    }
  }

  const destinationClose = target.close
  return {
    node: createNode({
      type: image ? 'image' : 'link',
      from: pos,
      to: destinationClose + 1,
      status: 'valid',
      markerRanges: [...markerRanges, { from: destinationClose, to: destinationClose + 1 }],
      contentRanges: [
        { from: labelStart, to: labelClose },
        { from: destinationStart, to: destinationClose },
      ],
      children: image ? [] : parseInline(source, labelStart, labelClose),
      data: {
        label: source.slice(labelStart, labelClose),
        destination: linkValue(source, target),
        ...(target.title ? { title: linkValue(source, target.title) } : {}),
      },
    }),
    next: destinationClose + 1,
  }
}

function parseAutolink(source: string, pos: number, to: number): InlineParseResult | undefined {
  if (source[pos] !== '<') {
    return undefined
  }

  const close = source.indexOf('>', pos + 1)

  if (close === -1 || close >= to) {
    return undefined
  }

  const value = source.slice(pos + 1, close)
  const kind = classifyAutolink(value)

  if (!kind) {
    return undefined
  }

  return {
    node: createNode({
      type: 'autolink',
      from: pos,
      to: close + 1,
      status: 'valid',
      markerRanges: [
        { from: pos, to: pos + 1 },
        { from: close, to: close + 1 },
      ],
      contentRanges: [{ from: pos + 1, to: close }],
      data: { kind, value },
    }),
    next: close + 1,
  }
}

function classifyAutolink(value: string): 'url' | 'email' | undefined {
  if (/^[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*$/.test(value)) {
    return 'url'
  }

  if (/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value)) {
    return 'email'
  }

  return undefined
}

/** A strike delimiter is exactly two unescaped tildes. Code-span contents are
 * opaque, and unmatched openers keep the same incomplete-node editing model as
 * emphasis. Single tildes and fence-length runs remain literal inline text. */
function parseStrikethrough(
  source: string,
  pos: number,
  to: number,
): InlineParseResult | undefined {
  if (
    source.slice(pos, pos + 2) !== '~~' ||
    source[pos - 1] === '~' ||
    source[pos + 2] === '~' ||
    pos + 2 >= to ||
    /\s/u.test(source[pos + 2]!)
  )
    return undefined
  let closing = -1
  for (let index = pos + 2; index < to;) {
    if (source[index] === '\\') {
      index += 2
      continue
    }
    if (source[index] === '`') {
      const end = consumeRun(source, index, to, '`')
      const codeEnd = findClosingRun(source, end, to, '`', end - index)
      if (codeEnd < 0) break
      index = codeEnd + end - index
      continue
    }
    if (source[index] === '~') {
      const end = consumeRun(source, index, to, '~')
      if (end - index === 2 && !/\s/u.test(source[index - 1]!)) {
        closing = index
        break
      }
      index = end
      continue
    }
    index++
  }
  const contentTo = closing < 0 ? to : closing
  return {
    node: createNode({
      type: 'strikethrough',
      from: pos,
      to: closing < 0 ? to : closing + 2,
      status: closing < 0 ? 'incomplete' : 'valid',
      markerRanges:
        closing < 0
          ? [{ from: pos, to: pos + 2 }]
          : [
              { from: pos, to: pos + 2 },
              { from: closing, to: closing + 2 },
            ],
      contentRanges: [{ from: pos + 2, to: contentTo }],
      ...(closing >= 0 ? { children: parseInline(source, pos + 2, closing) } : {}),
    }),
    next: closing < 0 ? to : closing + 2,
  }
}

function parseStrong(source: string, pos: number, to: number): InlineParseResult | undefined {
  if (pos + 2 > to || source.slice(pos, pos + 2) !== '**') {
    return undefined
  }

  const closing = findEmphasisClosing(source, pos + 2, to, 2)

  if (closing === -1 || closing >= to) {
    return {
      node: createNode({
        type: 'strong',
        from: pos,
        to,
        status: 'incomplete',
        markerRanges: [{ from: pos, to: pos + 2 }],
        contentRanges: [{ from: pos + 2, to }],
      }),
      next: to,
    }
  }

  return {
    node: createNode({
      type: 'strong',
      from: pos,
      to: closing + 2,
      status: 'valid',
      markerRanges: [
        { from: pos, to: pos + 2 },
        { from: closing, to: closing + 2 },
      ],
      contentRanges: [{ from: pos + 2, to: closing }],
      children: parseInline(source, pos + 2, closing),
    }),
    next: closing + 2,
  }
}

function parseEmphasis(source: string, pos: number, to: number): InlineParseResult | undefined {
  if (source[pos] !== '*' || (pos + 1 < to && source[pos + 1] === '*')) {
    return undefined
  }

  const closing = findEmphasisClosing(source, pos + 1, to, 1)

  if (closing === -1 || closing >= to) {
    return {
      node: createNode({
        type: 'emphasis',
        from: pos,
        to,
        status: 'incomplete',
        markerRanges: [{ from: pos, to: pos + 1 }],
        contentRanges: [{ from: pos + 1, to }],
      }),
      next: to,
    }
  }

  return {
    node: createNode({
      type: 'emphasis',
      from: pos,
      to: closing + 1,
      status: 'valid',
      markerRanges: [
        { from: pos, to: pos + 1 },
        { from: closing, to: closing + 1 },
      ],
      contentRanges: [{ from: pos + 1, to: closing }],
      children: parseInline(source, pos + 1, closing),
    }),
    next: closing + 1,
  }
}

function findEmphasisClosing(
  source: string,
  from: number,
  to: number,
  markerLength: 1 | 2,
): number {
  let nestedEmphasis = false

  for (let pos = from; pos < to;) {
    if (source[pos] === '\\') {
      pos += 2
      continue
    }

    if (source[pos] === '`') {
      const markerTo = consumeRun(source, pos, to, '`')
      const closing = findClosingRun(source, markerTo, to, '`', markerTo - pos)

      if (closing === -1) {
        // Preserve live-editing behavior: an unfinished code span may remain
        // an incomplete child of an otherwise closed emphasis node.
        for (let candidate = markerTo; candidate + markerLength <= to; candidate += 1) {
          if (source[candidate] === '*' && (markerLength === 1 || source[candidate + 1] === '*')) {
            return candidate
          }
        }
        return -1
      }

      // Complete code spans cannot contribute emphasis delimiters.
      pos = closing + (markerTo - pos)
      continue
    }

    if (source[pos] !== '*') {
      pos += 1
      continue
    }

    if (markerLength === 1) return pos

    if (pos + 1 < to && source[pos + 1] === '*') {
      // In **bold *italic***, the first star closes the nested emphasis;
      // the remaining two close strong. A plain ** still closes strong,
      // preserving an incomplete child while the user is typing.
      const closesNested = nestedEmphasis && pos + 2 < to && source[pos + 2] === '*'
      return pos + (closesNested ? 1 : 0)
    }

    nestedEmphasis = !nestedEmphasis
    pos += 1
  }

  return -1
}

function createTextNode(source: string, from: number, to: number): SyntaxNode {
  return createNode({
    type: 'text',
    from,
    to,
    status: 'valid',
    contentRanges: [{ from, to }],
    data: { value: source.slice(from, to) },
  })
}

function findNextSpecial(source: string, from: number, to: number): number {
  for (let pos = from; pos < to; pos += 1) {
    const char = source[pos]

    if (
      char === '\\' ||
      char === '`' ||
      char === '*' ||
      (char === '~' && source[pos + 1] === '~') ||
      char === '[' ||
      char === '!' ||
      char === '<' ||
      (char === ' ' && source[pos + 1] === ' ' && source[pos + 2] === '\n')
    ) {
      return pos
    }
  }

  return to
}

function consumeRun(source: string, from: number, to: number, char: string): number {
  let pos = from

  while (pos < to && source[pos] === char) {
    pos += 1
  }

  return pos
}

function findClosingRun(
  source: string,
  from: number,
  to: number,
  char: string,
  length: number,
): number {
  for (let pos = from; pos < to; pos += 1) {
    if (source[pos] !== char) {
      continue
    }

    const end = consumeRun(source, pos, to, char)

    if (end - pos === length) {
      return pos
    }

    pos = end - 1
  }

  return -1
}
