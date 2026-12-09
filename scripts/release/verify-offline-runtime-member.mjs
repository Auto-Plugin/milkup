import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import path from 'node:path'
import { finished } from 'node:stream/promises'
import { digestBoundedInstaller } from './in-app-probe/legacy-pe-launcher.mjs'
import {
  proveBaseRuntimeLayout,
  verifyPinnedExtractor,
} from './in-app-probe/nsis-target-member-proof.mjs'

const offlineName = 'MicrosoftEdgeWebView2RuntimeInstaller.exe'
export const bootstrapperName = 'MicrosoftEdgeWebview2Setup.exe'
const archiveLimit = 512 * 1024 * 1024

export function windowsRuntimeMember(listing, expectedBytes, mode) {
  assert(['embedBootstrapper', 'offlineInstaller'].includes(mode), 'Unknown Windows install mode')
  const offline = mode === 'offlineInstaller'
  const name = offline ? offlineName : bootstrapperName
  const layout = proveBaseRuntimeLayout(listing, offline ? 'windows-offline' : 'windows-standard')
  if (offline) assert.equal(layout.embeddedRuntimeBytes, expectedBytes)
  const entries = listing
    .replaceAll('\r\n', '\n')
    .split('\n----------\n')[1]
    .trim()
    .split(/\n{2,}/)
  const found = []
  for (const entry of entries) {
    const lines = entry.split('\n')
    const member = lines.find((line) => line.startsWith('Path = ')).slice(7)
    const basename = member.split(/[\\/]/).at(-1).toLowerCase()
    if (basename === name.toLowerCase()) {
      assert(member === name || member === '$TEMP\\' + name, 'Unexpected WebView2 member path')
      assert.deepEqual(
        lines.filter((line) => line.startsWith('Size = ')),
        ['Size = ' + expectedBytes],
      )
      found.push(member)
    } else {
      assert(
        ![bootstrapperName, offlineName, 'MicrosoftEdgeWebView2RuntimeInstallerX64.exe'].some(
          (other) => basename === other.toLowerCase(),
        ),
        'Archive mixes incompatible Microsoft WebView2 payloads',
      )
    }
  }
  assert.equal(found.length, 1, 'Expected one embedded Microsoft WebView2 member')
  return found[0]
}

export function offlineRuntimeMember(listing, expectedBytes) {
  return windowsRuntimeMember(listing, expectedBytes, 'offlineInstaller')
}

export async function verifyRuntimeStream(stream, expected) {
  let bytes = 0
  const hash = createHash('sha256')
  for await (const chunk of stream) {
    bytes += chunk.length
    assert(bytes <= expected.bytes, 'Extracted runtime exceeds verified input size')
    hash.update(chunk)
  }
  assert.equal(bytes, expected.bytes, 'Extracted runtime shorter than verified input')
  const sha256 = hash.digest('hex')
  assert.equal(sha256, expected.sha256, 'Extracted runtime differs from verified input')
  return { bytes, sha256 }
}

export async function verifyWindowsRuntimeMember(archive, extractor, expected, mode) {
  assert(['embedBootstrapper', 'offlineInstaller'].includes(mode), 'Unknown Windows install mode')
  const offline = mode === 'offlineInstaller'
  assert(
    Number.isSafeInteger(expected?.bytes) &&
      expected.bytes >= (offline ? 128 * 1024 * 1024 : 1) &&
      expected.bytes <= (offline ? archiveLimit : 8 * 1024 * 1024),
    offline ? 'Expected verified offline runtime size' : 'Expected verified bootstrapper size',
  )
  assert.match(expected.sha256, /^[0-9a-f]{64}$/)
  assert(
    path.isAbsolute(archive) && path.normalize(archive) === archive,
    'Expected canonical archive path',
  )
  const identity = await verifyPinnedExtractor(extractor)
  const snapshot = await digestBoundedInstaller(archive, archiveLimit)
  const list = spawnSync(extractor, ['l', '-slt', '-sccUTF-8', '-bd', '--', archive], {
    windowsHide: true,
    timeout: 45000,
    maxBuffer: 128 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  assert(
    !list.error && list.status === 0 && list.signal === null && !list.stderr.length,
    '7-Zip could not list Windows archive',
  )
  const member = windowsRuntimeMember(
    new TextDecoder('utf-8', { fatal: true }).decode(list.stdout),
    expected.bytes,
    mode,
  )
  const child = spawn(
    extractor,
    ['x', '-so', '-spd', '-sccUTF-8', '-bd', '-bso0', '-bsp0', '-bse2', '--', archive, member],
    {
      windowsHide: true,
      timeout: 120000,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  let hasDiagnostic = false
  child.stderr.on('data', () => {
    hasDiagnostic = true
    child.kill()
  })
  try {
    const [payload, [code, signal]] = await Promise.all([
      verifyRuntimeStream(child.stdout, expected),
      once(child, 'close'),
      finished(child.stderr),
    ])
    assert(
      code === 0 && signal === null && !hasDiagnostic,
      '7-Zip could not extract exact runtime member',
    )
    assert.deepEqual(
      await digestBoundedInstaller(archive, archiveLimit),
      snapshot,
      'Windows archive changed during inspection',
    )
    return { member, ...payload, archiveSha256: snapshot.sha256, ...identity }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill()
  }
}

export function verifyOfflineRuntimeMember(archive, extractor, expected) {
  return verifyWindowsRuntimeMember(archive, extractor, expected, 'offlineInstaller')
}
