import { invoke, isTauri } from '@tauri-apps/api/core'

type Discovery = { status: 'available' | 'current'; version: string } | { status: 'indeterminate' }

export function nativeOfficialReleases() {
  return {
    check: (): Promise<Discovery> =>
      isTauri() ? invoke('official_release_check') : Promise.resolve({ status: 'indeterminate' }),
    open: (): Promise<void> => invoke('official_release_open'),
  }
}

export function createOfficialReleaseDiscovery(
  host: ReturnType<typeof nativeOfficialReleases>,
  changed: () => void,
) {
  let result: Discovery | undefined
  let busy: 'check' | 'open' | undefined
  let error = ''
  let disposed = false

  return {
    get state() {
      return { result, busy, error }
    },
    async check() {
      if (busy || disposed) return
      result = undefined
      busy = 'check'
      error = ''
      changed()
      try {
        result = await host.check()
      } catch {
        error = '无法检查 GitHub 发行版本，请稍后重试。'
      } finally {
        busy = undefined
        if (!disposed) changed()
      }
    },
    async open() {
      if (busy || disposed || result?.status !== 'available') return
      busy = 'open'
      error = ''
      changed()
      try {
        await host.open()
      } catch {
        error = '无法打开 GitHub 发行页面，请重试。'
      } finally {
        busy = undefined
        if (!disposed) changed()
      }
    },
    dispose() {
      disposed = true
    },
  }
}
