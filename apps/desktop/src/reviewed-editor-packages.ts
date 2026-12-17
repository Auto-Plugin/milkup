import type { PluginCatalogGeneration } from './plugin-catalog-contract'

// These seals identify complete reviewed Worker packages, including their resources.
// Only the host's bundled first install can use this policy. A matching plugin ID or
// capability fingerprint alone never authorizes code from an imported package.
const packages = [
  Object.freeze({
    pluginId: 'milkup.images',
    version: '1.1.0',
    permissions: Object.freeze(['document:read', 'document:write', 'images:import']),
    manifestSha256: '06ca159501a8c8491c946bc13f70b33cf5017ae4ca45095a98aea721e044deb4',
    contentSha256: '4ebc164ada3c96519f6453ee5dcc651c5e8b2b1c211803168e39914414ae942e',
  }),
  Object.freeze({
    pluginId: 'milkup.outline',
    version: '1.3.11',
    permissions: Object.freeze(['document:read']),
    manifestSha256: '039eb875323f20065e1fa044c5d061b244231f75497db6f2b19d08fa12395443',
    contentSha256: '6d98f4e5ac7ad6091416d132fd123f646712c81df26afb788ed9cc811173d6e1',
  }),
] as const

export function reviewedEditorPackage(id: string) {
  return packages.find((item) => item.pluginId === id)
}

export function matchesReviewedEditorPackage(
  generation: Pick<
    PluginCatalogGeneration,
    'manifest' | 'sourcePath' | 'manifestSha256' | 'contentSha256'
  >,
): boolean {
  const { manifest, sourcePath, manifestSha256, contentSha256 } = generation
  const reviewed = reviewedEditorPackage(manifest.id)
  return (
    !!reviewed &&
    manifest.host === 'worker' &&
    manifest.version === reviewed.version &&
    sourcePath === `bundled:${reviewed.pluginId}-${reviewed.version}.milkup-plugin` &&
    JSON.stringify(manifest.permissions) === JSON.stringify(reviewed.permissions) &&
    manifestSha256 === reviewed.manifestSha256 &&
    contentSha256 === reviewed.contentSha256
  )
}
