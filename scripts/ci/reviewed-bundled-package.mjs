import assert from 'node:assert/strict'
import {
  matchesReviewedEditorPackage,
  reviewedEditorPackage,
} from '../../apps/desktop/src/reviewed-editor-packages.ts'
import { REVIEWED_MERMAID_PACKAGE } from '../../apps/desktop/src/reviewed-mermaid-package.ts'
import {
  assertReviewedMermaidPackage,
  nativePackageSeals,
} from '../../plugins/diagrams-worker/scripts/package-seals.mjs'

export function reviewedBundledPackageSeals(item, archive) {
  if (item.directory === 'plugins/diagrams-worker')
    return assertReviewedMermaidPackage(archive, REVIEWED_MERMAID_PACKAGE)
  if (!reviewedEditorPackage(item.id)) return undefined
  const seals = nativePackageSeals(archive)
  assert.equal(archive.manifest.id, item.id)
  assert(
    matchesReviewedEditorPackage({
      manifest: archive.manifest,
      sourcePath: 'bundled:' + item.name,
      ...seals,
    }),
    `Reviewed ${item.id} package drift: ${JSON.stringify(seals)}`,
  )
  return seals
}
