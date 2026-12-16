import type { ControlledRendererElement } from '@milkup/view-dom'
import { describe, expect, it, vi } from 'vitest'

import {
  applyTreeWindow,
  describeTreeWindow,
  planTreeWindow,
  publishTreeWindow,
} from './retained-tree-rows'

const hint = 'plugin-virtual-list plugin-tree-retain-rows-v1'
const heading = (rank: number, active: number, id = rank): ControlledRendererElement => ({
  type: 'element',
  tag: 'span',
  attributes: { role: 'treeitem' },
  children: [
    { type: 'element', tag: 'span' },
    {
      type: 'element',
      tag: 'button',
      text: 'Repeated heading',
      attributes: { 'aria-current': rank === active ? 'location' : 'false' },
      action: { command: 'navigate', input: { id } },
    },
  ],
})

function windowFor(active: number, follow: boolean, start = 0, change = -1) {
  return describeTreeWindow(
    {
      type: 'element',
      tag: 'span',
      children: [
        {
          type: 'element',
          tag: 'span',
          attributes: {
            role: 'tree',
            class: hint,
            'data-virtual-list': 'headings',
            'data-virtual-start': String(start),
            'data-virtual-end': String(start + 4),
            'data-virtual-active': String(active),
            'data-virtual-follow-active': String(follow),
          },
          children: Array.from({ length: 4 }, (_, i) =>
            heading(start + i, active, change === start + i ? 100 : start + i),
          ),
        },
      ],
    },
    500,
  )!
}

function mounted() {
  const items = Array.from({ length: 4 }, () => {
    const firstChild = {}
    const lastChild = {}
    return { firstChild, lastChild, childNodes: [firstChild, lastChild], replaceWith: vi.fn() }
  })
  const list = {
    className: hint,
    childNodes: [{}, ...items, {}],
    dataset: { virtualStart: '0', virtualEnd: '4', virtualActive: '0' },
  }
  const body = { querySelector: () => list } as unknown as HTMLElement
  const previous = publishTreeWindow(body, windowFor(0, false), 1)!
  return { previous, items, list }
}

describe('active item changes within one published tree window', () => {
  it('retains unchanged bindings at the same rank and replaces both active rows', () => {
    const { previous, items } = mounted()
    const plan = planTreeWindow(previous, windowFor(2, true, 0, 2), 'follow')!
    expect(plan.freshCount).toBe(2)
    const tree = plan.output.children[0] as ControlledRendererElement
    expect(tree.children).toEqual([heading(0, 2), heading(2, 2, 100)])
    const fresh = [{}, {}]
    applyTreeWindow(plan, { childNodes: fresh } as unknown as HTMLElement)
    expect(items[0]!.replaceWith).toHaveBeenCalledWith(fresh[0])
    expect(items[2]!.replaceWith).toHaveBeenCalledWith(fresh[1])
    expect(items[1]!.replaceWith).not.toHaveBeenCalled()
    expect(items[3]!.replaceWith).not.toHaveBeenCalled()
  })

  it('does not cross a scroll, range change, missing follow, or unrelated command change', () => {
    const { previous } = mounted()
    expect(planTreeWindow(previous, windowFor(2, true), 'scroll')).toBeUndefined()
    expect(planTreeWindow(previous, windowFor(2, true, 1), 'follow')).toBeUndefined()
    expect(planTreeWindow(previous, windowFor(2, false), 'follow')).toBeUndefined()
    expect(planTreeWindow(previous, windowFor(2, true, 0, 1), 'follow')).toBeUndefined()
    expect(planTreeWindow(previous, windowFor(4, true), 'follow')).toBeUndefined()
    expect(planTreeWindow(previous, windowFor(0, true), 'follow')).toBeUndefined()
  })

  it('rejects replaced controls and unrecognized retention hints', () => {
    const { previous, list, items } = mounted()
    const output = windowFor(2, true)
    list.className = 'plugin-virtual-list'
    expect(planTreeWindow(previous, output, 'follow')).toBeUndefined()
    list.className = hint
    items[1]!.lastChild = {}
    expect(planTreeWindow(previous, output, 'follow')).toBeUndefined()
  })
})
