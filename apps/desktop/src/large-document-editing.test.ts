import { ChangeSet, LargeEditSession } from '@milkup/core'
import { describe, expect, it, vi } from 'vitest'

import {
  applyLargeDocumentEditBatch,
  mapLargeTextEditsToDesktopChanges,
} from './large-document-editing'
import type { DesktopLargeTextFileService } from './large-file-service'

describe('large document editing bridge', () => {
  it('maps core UTF-16 edit log entries to native large text changes', () => {
    expect(
      mapLargeTextEditsToDesktopChanges([
        { from: 2, to: 4, insert: 'x', deletedText: 'bc' },
        { from: 8, to: 8, insert: '!', deletedText: '' },
      ]),
    ).toEqual([
      { fromUtf16: 2, toUtf16: 4, insert: 'x' },
      { fromUtf16: 8, toUtf16: 8, insert: '!' },
    ])
  })

  it('applies pending visible edits through apply_large_text_file_changes only', async () => {
    const service = createService()
    const session = new LargeEditSession({ documentId: 'large-doc', baseVersion: 7 })
    const batch = session.recordVisibleEdits(ChangeSet.replace(6, 11, 'milkup'), ['world'])

    await expect(
      applyLargeDocumentEditBatch({
        service,
        documentId: 'large-doc',
        expectedVersion: 7,
        batch,
      }),
    ).resolves.toMatchObject({ documentId: 'large-doc', version: 8, utf16Length: 900 })

    expect(service.applyChanges).toHaveBeenCalledWith('large-doc', 7, [
      { fromUtf16: 6, toUtf16: 11, insert: 'milkup' },
    ])
    expect(service.flush).not.toHaveBeenCalled()
    expect(service.readChunk).not.toHaveBeenCalled()
  })

  it('does not call native apply for an empty visible edit batch', async () => {
    const service = createService()

    await expect(
      applyLargeDocumentEditBatch({
        service,
        documentId: 'large-doc',
        expectedVersion: 7,
        batch: { edits: [] },
      }),
    ).resolves.toBeUndefined()

    expect(service.applyChanges).not.toHaveBeenCalled()
  })
})

function createService(): DesktopLargeTextFileService {
  return {
    open: vi.fn(),
    readChunk: vi.fn(),
    readLineWindow: vi.fn(),
    applyChanges: vi.fn(async () => ({
      documentId: 'large-doc',
      path: 'D:/notes/large.md',
      version: 8,
      sizeBytes: 1024,
      diskSnapshotHash: 'opened',
      utf16Length: 900,
      lineCount: 12,
    })),
    flush: vi.fn(),
    flushAs: vi.fn(),
    close: vi.fn(),
  }
}

it('restores opaque native history instead of treating its empty edit array as a no-op', async () => {
  const service = createService()
  const restore = vi.fn().mockResolvedValue({
    documentId: 'doc',
    path: '/notes/doc.md',
    version: 4,
    sizeBytes: 10,
    diskSnapshotHash: 'opened',
    utf16Length: 6,
    lineCount: 2,
  })
  await expect(
    applyLargeDocumentEditBatch({
      service,
      documentId: 'doc',
      expectedVersion: 3,
      batch: { edits: [], nativeHistory: { token: 'snapshot', direction: 'undo' } },
      restoreNativeHistory: restore,
    }),
  ).resolves.toMatchObject({ version: 4, sizeBytes: 10, utf16Length: 6 })
  expect(restore).toHaveBeenCalledWith('snapshot', 'undo')
  expect(service.applyChanges).not.toHaveBeenCalled()
})
