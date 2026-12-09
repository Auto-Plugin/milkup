import { beforeEach, expect, it, vi } from 'vitest'
import { invoke, isTauri } from '@tauri-apps/api/core'
import { createOfficialReleaseDiscovery, nativeOfficialReleases } from './official-release'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), isTauri: vi.fn() }))
beforeEach(() => vi.resetAllMocks())

it('uses only the two parameterless native discovery commands', async () => {
  vi.mocked(isTauri).mockReturnValue(true)
  vi.mocked(invoke).mockResolvedValueOnce({ status: 'available', version: '3.0.0' })
  const discovery = createOfficialReleaseDiscovery(nativeOfficialReleases(), vi.fn())
  await discovery.open()
  await Promise.all([discovery.check(), discovery.check(), discovery.open()])
  expect(discovery.state.result).toEqual({ status: 'available', version: '3.0.0' })
  await Promise.all([discovery.open(), discovery.open()])
  expect(vi.mocked(invoke).mock.calls).toEqual([
    ['official_release_check'],
    ['official_release_open'],
  ])
})

it('keeps a failed opener retryable and invalidates the old page before rechecking', async () => {
  vi.mocked(isTauri).mockReturnValue(true)
  const discovery = createOfficialReleaseDiscovery(nativeOfficialReleases(), vi.fn())
  vi.mocked(invoke).mockResolvedValueOnce({ status: 'available', version: '3.0.0' })
  await discovery.check()
  vi.mocked(invoke).mockRejectedValueOnce(Error('browser unavailable'))
  await discovery.open()
  expect(discovery.state.error).toContain('无法打开')
  await discovery.open()
  expect(discovery.state.error).toBe('')
  vi.mocked(invoke).mockRejectedValueOnce(Error('rate limited'))
  const pending = discovery.check()
  expect(discovery.state.result).toBeUndefined()
  await pending
  expect(discovery.state.error).toContain('无法检查')
  await discovery.open()
  expect(vi.mocked(invoke).mock.calls).toEqual([
    ['official_release_check'],
    ['official_release_open'],
    ['official_release_open'],
    ['official_release_check'],
  ])
})

it('reports an indeterminate result without a desktop host', async () => {
  const discovery = createOfficialReleaseDiscovery(nativeOfficialReleases(), vi.fn())
  vi.mocked(isTauri).mockReturnValue(false)
  await discovery.check()
  expect(discovery.state.result).toEqual({ status: 'indeterminate' })
  await discovery.open()
  expect(invoke).not.toHaveBeenCalled()
})
