import type { DocumentSession, FileWatchEvent, SaveBlockReason } from '@milkup/tauri-bridge'

export function blockedSaveNotice(
  reason: SaveBlockReason,
  state: DocumentSession['externalChangeState'],
): string {
  if (reason === 'readonly') return '当前文档为只读，无法保存。'
  if (state === 'deleted-clean') return '原路径下已找不到文件。请另存为新文件。'
  if (state === 'modified-clean')
    return '文件已在编辑器外修改，未覆盖磁盘文件。请从文件菜单重新载入外部更改。'
  return '文件已在编辑器外发生变化，未覆盖磁盘文件。请先另存为新文件。'
}

export function blockedReloadNotice(
  state: Exclude<DocumentSession['externalChangeState'], 'modified-clean'>,
): string {
  switch (state) {
    case 'conflict':
      return '无法重新载入。当前编辑已保留，请先另存为新文件。'
    case 'deleted-clean':
      return '原文件已删除，无法重新载入。请用“另存为”保留当前内容。'
    case 'none':
      return '当前没有可重新载入的外部更改。'
  }
}

/** Own-save echoes must not replace a successful-save notice with an external warning. */
export function externalFileNotice(
  state: DocumentSession['externalChangeState'],
  kind: FileWatchEvent['kind'],
): string | undefined {
  if (state === 'none') return undefined
  if (state === 'conflict') {
    return kind === 'deleted'
      ? '原文件已在编辑器外删除。未保存编辑已保留；请另存为新文件。'
      : '文件已在编辑器外发生变化。未保存编辑已保留；请先另存为新文件，再打开外部版本。'
  }
  return state === 'deleted-clean'
    ? '原文件已在编辑器外删除。当前内容仍保留，可另存为新文件。'
    : '文件已在编辑器外修改。当前显示的仍是旧版本；可从文件菜单重新载入外部更改。'
}
