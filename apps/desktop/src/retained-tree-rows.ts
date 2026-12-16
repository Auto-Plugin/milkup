import type { ControlledRendererElement, ControlledRendererOutput } from '@milkup/view-dom'

// Only public, opt-in two-control tree rows are eligible. An arbitrary renderer
// can include fields, nested trees or actions whose inputs cannot be compared.
type Output = ControlledRendererOutput
type ElementOutput = ControlledRendererElement

// Treat the hint as an optional protocol. An unversioned prototype, a future
// revision, or conflicting hints must all take the full render path.
export function retainsTreeRows(className: string | undefined): boolean {
  if (typeof className !== 'string') return false
  const prefix = 'plugin-tree-retain-rows'
  const hints = className
    .split(/[\t\n\f\r ]+/)
    .filter((name) => name === prefix || name.startsWith(prefix + '-'))
  return hints.length === 1 && hints[0] === prefix + '-v1'
}

// Commands close over their original renderer output. Remember that exact
// source for as long as its row survives, even across several window shifts.
const bindings = new WeakMap<
  ChildNode,
  {
    source: Output
    first: ChildNode | null
    last: ChildNode | null
  }
>()

function element(value: Output | undefined): value is ElementOutput {
  return typeof value === 'object' && value !== null && value.type === 'element'
}

function plainButtonOrPlaceholder(value: Output): boolean {
  if (!element(value) || value.children?.length || value.attributes?.['data-host-icon'])
    return false
  if (value.tag === 'span') return !value.action
  if (value.tag !== 'button' || !value.action) return false
  const input = value.action.input
  // Restrict comparison to flat command records. In particular JSON would
  // conflate missing keys with undefined and non-finite numbers with null.
  return (
    input !== null &&
    typeof input === 'object' &&
    (Object.getPrototypeOf(input) === Object.prototype || Object.getPrototypeOf(input) === null) &&
    Object.values(input).every(
      (v) =>
        typeof v === 'string' ||
        typeof v === 'boolean' ||
        (typeof v === 'number' && Number.isFinite(v) && !Object.is(v, -0)),
    )
  )
}

export function describeTreeWindow(output: Output, limit: number) {
  if (!element(output) || output.tag !== 'span' || !output.children || output.action) return
  const children = output.children
  const tree = children.find(
    (child) => element(child) && retainsTreeRows(child.attributes?.class),
  )
  if (
    !element(tree) ||
    tree.tag !== 'span' ||
    tree.action ||
    tree.attributes?.role !== 'tree' ||
    !tree.attributes['data-virtual-list'] ||
    tree.text !== undefined ||
    !tree.children?.length ||
    tree.children.length > limit
  )
    return
  const start = Number(tree.attributes['data-virtual-start'])
  const end = Number(tree.attributes['data-virtual-end'])
  if (!Number.isSafeInteger(start) || start < 0 || end - start !== tree.children.length) return
  const keys: string[] = []
  for (const row of tree.children) {
    if (
      !element(row) ||
      row.tag !== 'span' ||
      row.action ||
      row.text !== undefined ||
      row.attributes?.role !== 'treeitem' ||
      row.children?.length !== 2 ||
      !row.children.every(plainButtonOrPlaceholder)
    )
      return
    // Include the entire controlled description, including every command and
    // its payload. Equal text or equal decorated DOM cannot identify a binding.
    keys.push(JSON.stringify(row))
  }
  return { output, children, tree, start, end, keys }
}

type WindowRows = NonNullable<ReturnType<typeof describeTreeWindow>>

export interface PublishedTreeWindow {
  list: HTMLElement
  nodes: ChildNode[]
  start: number
  keys: string[]
  selectionRevision: unknown
}

export function publishTreeWindow(
  body: HTMLElement,
  window: WindowRows,
  selectionRevision: unknown,
): PublishedTreeWindow | undefined {
  const list = body.querySelector<HTMLElement>('[data-virtual-list]')
  if (!list || !retainsTreeRows(list.className) || list.childNodes.length !== window.keys.length + 2)
    return
  const nodes = Array.from(list.childNodes)
  for (const [index, source] of window.tree.children!.entries()) {
    const node = nodes[index + 1]!
    if (node.childNodes.length !== 2) return
    if (!bindings.has(node))
      bindings.set(node, { source, first: node.firstChild, last: node.lastChild })
  }
  return {
    list,
    nodes,
    start: window.start,
    keys: window.keys,
    selectionRevision,
  }
}

export function planTreeWindow(
  previous: PublishedTreeWindow,
  next: WindowRows,
  reason: 'scroll' | 'follow',
) {
  const { list, nodes, start, keys } = previous
  const end = start + keys.length
  const lo = Math.max(start, next.start)
  const hi = Math.min(end, next.end)
  const stationary = start === next.start && end === next.end
  if (
    lo >= hi ||
    !retainsTreeRows(list.className) ||
    stationary !== (reason === 'follow') ||
    list.childNodes.length !== nodes.length ||
    Number(list.dataset.virtualStart) !== start ||
    Number(list.dataset.virtualEnd) !== end ||
    nodes.some((node, i) => node !== list.childNodes[i])
  )
    return
  const wasActive = Number(list.dataset.virtualActive)
  const active = Number(next.tree.attributes?.['data-virtual-active'])
  if (
    stationary &&
    (next.tree.attributes?.['data-virtual-follow-active'] !== 'true' ||
      !Number.isSafeInteger(active) ||
      active < start ||
      active >= end ||
      active === wasActive)
  )
    return
  const changed: ChildNode[] = []
  const fresh: Output[] = []
  for (let i = lo; i < hi; i++) {
    const row = nodes[1 + i - start]!
    const bound = bindings.get(row)
    const key = keys[i - start]
    if (
      !bound ||
      row.childNodes.length !== 2 ||
      bound.first !== row.firstChild ||
      bound.last !== row.lastChild ||
      JSON.stringify(bound.source) !== key
    )
      return
    if (key !== next.keys[i - next.start]) {
      // Leave every changed command with a freshly validated control. During
      // a follow only the old and new active ranks may need new rows.
      if (!stationary || (i !== wasActive && i !== active)) return
      changed.push(row)
      fresh.push(next.tree.children![i - next.start]!)
    }
  }

  // The controlled renderer still validates the shell and every new row.
  const rows = next.tree.children!
  const prefix = lo - next.start
  if (!stationary) fresh.push(...rows.slice(0, prefix), ...rows.slice(hi - next.start))
  const children = next.children.map((child) =>
    child === next.tree ? { ...next.tree, children: fresh } : child,
  )
  return {
    output: { ...next.output, children },
    list,
    reason,
    changed,
    first: nodes[1 + lo - start]!,
    last: nodes[hi - start]!,
    prefix,
    freshCount: fresh.length,
  }
}

export type TreeWindowPlan = NonNullable<ReturnType<typeof planTreeWindow>>

export function applyTreeWindow(plan: TreeWindowPlan, incoming: HTMLElement): void {
  const { list, first, last, prefix } = plan
  const nodes = Array.from(incoming.childNodes)
  if (plan.reason === 'follow') {
    // Existing spacers already represent this exact range.
    plan.changed.forEach((row, i) => row.replaceWith(nodes[i]!))
    return
  }
  // The new spacers travel with their respective edges. Never detach a kept
  // row, even briefly, or write a previously sampled scrollTop.
  while (list.firstChild !== first) list.firstChild!.remove()
  while (list.lastChild !== last) list.lastChild!.remove()
  list.prepend(...nodes.slice(0, prefix + 1))
  list.append(...nodes.slice(prefix + 1))
}
