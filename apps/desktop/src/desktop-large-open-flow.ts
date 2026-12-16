import type { DocumentLineWindow, LargeEditSession } from '@milkup/core'

import type {
  DesktopLargeTextFileSnapshot,
  DesktopLargeTextFileService,
} from './large-file-service'
import { LargeDocumentSource } from './large-document-source'

export interface LargeDocumentPreviewState {
  readonly documentId: string
  readonly path: string
  readonly version: number
  readonly sizeBytes: number
  readonly lineCount: number
  readonly diskSnapshotHash: string
  readonly source: LargeDocumentSource
  readonly window: DocumentLineWindow
  readonly editSession?: LargeEditSession
}

export interface OpenLargeDocumentPreviewOptions {
  readonly service: DesktopLargeTextFileService
  readonly documentId: string
  readonly path: string
  readonly previewLineCount: number
}

export async function openLargeDocumentPreview(
  options: OpenLargeDocumentPreviewOptions,
): Promise<LargeDocumentPreviewState> {
  const opened = await options.service.open(options.documentId, options.path)
  const source = new LargeDocumentSource({ ...opened, service: options.service })
  let firstWindow: DocumentLineWindow
  try {
    firstWindow = await source.readLineWindow(
      1,
      Math.min(options.previewLineCount, opened.lineCount),
    )
  } catch (error) {
    await options.service.close(opened.documentId).catch(() => undefined)
    throw error
  }

  return createLargeDocumentPreview(opened, source, firstWindow)
}

export function createLargeDocumentPreview(
  opened: DesktopLargeTextFileSnapshot,
  source: LargeDocumentSource,
  window: DocumentLineWindow,
  editSession?: LargeEditSession,
): LargeDocumentPreviewState {
  return Object.freeze({
    documentId: opened.documentId,
    path: opened.path,
    version: opened.version,
    sizeBytes: opened.sizeBytes,
    lineCount: opened.lineCount,
    diskSnapshotHash: opened.diskSnapshotHash,
    source,
    window,
    ...(editSession === undefined ? {} : { editSession }),
  })
}

export function formatLargeDocumentPreviewText(preview: LargeDocumentPreviewState): string {
  const header = [
    `Large file preview: ${preview.path}`,
    `Size: ${formatBytes(preview.sizeBytes)} · Lines: ${preview.lineCount} · Version: ${preview.version}`,
    `Showing lines ${preview.window.fromLine}-${preview.window.toLine}. Visible-window editing is available in the source-backed view.`,
    '',
  ]

  return [...header, ...preview.window.lines.map((line) => line.text)].join('\n')
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`
  }

  const units = ['KiB', 'MiB', 'GiB'] as const
  let value = bytes / 1024

  for (const unit of units) {
    if (value < 1024 || unit === 'GiB') {
      return `${Math.round(value * 10) / 10} ${unit}`
    }

    value /= 1024
  }

  return `${Math.round(value * 10) / 10} GiB`
}
