import { editingKeys, editingRecord, assertPluginEditingId } from './editing-schema'
export interface PluginResourcesOperationOptions {
  readonly signal?: AbortSignal
}
export type PluginResourcesDestination = 'base64' | 'upload' | 'folder'
export type PluginResourcesStrategy =
  'document' | 'assets' | 'document-assets' | 'custom' | PluginResourcesDestination
export interface PluginResourcesPrepareRequest {
  readonly pasteId?: string
  /** Destinations independent of a saved document. The host owns all grants and credentials. */
  readonly destination?: PluginResourcesDestination
}
export type PluginResourcesPrepareResult =
  { readonly status: 'ready'; readonly id: string } | { readonly status: 'cancelled' }
export type PluginResourcesMimeType =
  'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | 'image/bmp' | 'image/svg+xml'
export interface PluginResourcesSource {
  readonly id: string
  /** Additional single-use grants, in the original order. Stage all in one edit. */
  readonly additionalIds?: readonly string[]
  readonly name: string
  readonly mimeType: PluginResourcesMimeType
  readonly sizeBytes: number
}
export interface PluginResourcesStageRequest {
  readonly sourceId: string
  readonly snapshotId: string
  readonly strategy: PluginResourcesStrategy
  readonly directory?: string
}
export interface PluginResourcesAsset {
  readonly id: string
  /** Use verbatim as an image destination with this asset ID in the same edit.
   * Host-only destinations are expanded at commit, without sending bytes or local paths to plugins. */
  readonly reference: string
  readonly mimeType: PluginResourcesMimeType
  readonly width: number
  readonly height: number
  readonly sizeBytes: number
}
export interface PluginResourcesHost {
  prepareDocument(
    request?: PluginResourcesPrepareRequest,
    options?: PluginResourcesOperationOptions,
  ): Promise<PluginResourcesPrepareResult>
  choose(
    intentId: string,
    options?: PluginResourcesOperationOptions,
  ): Promise<PluginResourcesSource | null>
  stage(
    request: PluginResourcesStageRequest,
    options?: PluginResourcesOperationOptions,
  ): Promise<PluginResourcesAsset>
  abort(id: string, options?: PluginResourcesOperationOptions): Promise<void>
}
export const PLUGIN_RESOURCES_ERROR_CODES = [
  'revoked',
  'invalid-input',
  'invalid-token',
  'gesture-required',
  'stale',
  'readonly',
  'busy',
  'too-large',
  'unsupported',
  'aborted',
  'unavailable',
] as const
export type PluginResourcesErrorCode = (typeof PLUGIN_RESOURCES_ERROR_CODES)[number]
export class PluginResourcesError extends Error {
  constructor(readonly code: PluginResourcesErrorCode) {
    super(`Resource operation failed: ${code}`)
    this.name = 'PluginResourcesError'
  }
}
function fail(): never {
  throw new PluginResourcesError('invalid-input')
}
export function assertPluginResourcesId(value: unknown): asserts value is string {
  try {
    assertPluginEditingId(value)
  } catch {
    fail()
  }
}
export function copyPluginResourcesPrepareRequest(value: unknown): PluginResourcesPrepareRequest {
  if (value === undefined) return Object.freeze({})
  if (!editingRecord(value) || !editingKeys(value, [], ['pasteId', 'destination'])) fail()
  if (value.pasteId !== undefined) assertPluginResourcesId(value.pasteId)
  if (
    value.destination !== undefined &&
    !['base64', 'upload', 'folder'].includes(value.destination as string)
  )
    fail()
  return Object.freeze({ ...value })
}
export function copyPluginResourcesPrepareResult(value: unknown): PluginResourcesPrepareResult {
  if (!editingRecord(value)) fail()
  if (value.status === 'cancelled' && editingKeys(value, ['status']))
    return Object.freeze({ status: 'cancelled' })
  if (value.status !== 'ready' || !editingKeys(value, ['status', 'id'])) fail()
  assertPluginResourcesId(value.id)
  return Object.freeze({ status: 'ready', id: value.id })
}
export function copyPluginResourcesStageRequest(value: unknown): PluginResourcesStageRequest {
  if (
    !editingRecord(value) ||
    !editingKeys(value, ['sourceId', 'snapshotId', 'strategy'], ['directory'])
  )
    fail()
  assertPluginResourcesId(value.sourceId)
  assertPluginResourcesId(value.snapshotId)
  if (
    !['document', 'assets', 'document-assets', 'custom', 'base64', 'folder', 'upload'].includes(
      value.strategy as string,
    )
  )
    fail()
  if (value.strategy === 'custom') {
    if (
      typeof value.directory !== 'string' ||
      !value.directory ||
      value.directory.length > 384 ||
      value.directory.split('/').length > 12 ||
      value.directory
        .split('/')
        .some((part) => !part || /[. ]$|[<>:"|?*\\\x00-\x1f\x7f]/u.test(part))
    )
      fail()
  } else if (value.directory !== undefined) fail()
  return Object.freeze({ ...value }) as unknown as PluginResourcesStageRequest
}
function mimeSize(value: Record<string, unknown>) {
  if (
    !['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp', 'image/svg+xml'].includes(
      value.mimeType as string,
    ) ||
    !Number.isSafeInteger(value.sizeBytes) ||
    (value.sizeBytes as number) < 1 ||
    (value.sizeBytes as number) > 16777216
  )
    fail()
}
export function copyPluginResourcesSource(value: unknown): PluginResourcesSource | null {
  if (value === null) return null
  if (
    !editingRecord(value) ||
    !editingKeys(value, ['id', 'name', 'mimeType', 'sizeBytes'], ['additionalIds'])
  )
    fail()
  assertPluginResourcesId(value.id)
  mimeSize(value)
  if (
    typeof value.name !== 'string' ||
    value.name.length > 256 ||
    /[\\/\x00-\x1f]/.test(value.name)
  )
    fail()
  if (value.additionalIds !== undefined) {
    if (
      !Array.isArray(value.additionalIds) ||
      value.additionalIds.length < 1 ||
      value.additionalIds.length > 7
    )
      fail()
    for (const id of value.additionalIds) assertPluginResourcesId(id)
    if (new Set([value.id, ...value.additionalIds]).size !== 1 + value.additionalIds.length) fail()
    return Object.freeze({
      ...value,
      additionalIds: Object.freeze([...value.additionalIds]),
    }) as unknown as PluginResourcesSource
  }
  return Object.freeze({ ...value }) as unknown as PluginResourcesSource
}
export function copyPluginResourcesAsset(value: unknown): PluginResourcesAsset {
  if (
    !editingRecord(value) ||
    !editingKeys(value, ['id', 'reference', 'mimeType', 'width', 'height', 'sizeBytes'])
  )
    fail()
  assertPluginResourcesId(value.id)
  mimeSize(value)
  for (const k of ['width', 'height'])
    if (!Number.isSafeInteger(value[k]) || (value[k] as number) < 1 || (value[k] as number) > 16384)
      fail()
  if ((value.width as number) * (value.height as number) > 40000000) fail()
  if (value.reference === 'milkup-asset:' + value.id)
    return Object.freeze({ ...value }) as unknown as PluginResourcesAsset
  if (
    typeof value.reference !== 'string' ||
    value.reference.length > 2048 ||
    /[\\\x00-\x20:#?]/.test(value.reference) ||
    value.reference.startsWith('/') ||
    value.reference.split('/').some((p) => !p || p === '.' || p === '..')
  )
    fail()
  return Object.freeze({ ...value }) as unknown as PluginResourcesAsset
}
