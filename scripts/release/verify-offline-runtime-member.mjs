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

const runtimeName = 'MicrosoftEdgeWebView2RuntimeInstaller.exe'
const archiveLimit = 512 * 1024 * 1024

export function offlineRuntimeMember(listing, expectedBytes) {
  const layout = proveBaseRuntimeLayout(listing, 'windows-offline')
  assert.equal(
    layout.embeddedRuntimeBytes,
    expectedBytes,
    'Listed runtime size differs from verified input',
  )
  // The layout check above enforces a unique member. Use its actual path for exact extraction.
  const entries = listing.replaceAll('\r\n', '\n').split('\n----------\n')[1]
  const allowed = new Set([runtimeName, '$TEMP\\' + runtimeName])
  const paths = entries
    .split('\n')
    .filter((line) => line.startsWith('Path = '))
    .map((line) => line.slice(7))
  const member = paths.find((name) => allowed.has(name))
  assert(member, 'Verified runtime member path missing')
  return member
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

export async function verifyOfflineRuntimeMember(archive, extractor, expected) {
  assert(
    Number.isSafeInteger(expected?.bytes) &&
      expected.bytes >= 128 * 1024 * 1024 &&
      expected.bytes <= archiveLimit,
    'Expected verified offline runtime size',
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
    '7-Zip could not list offline archive',
  )
  const member = offlineRuntimeMember(
    new TextDecoder('utf-8', { fatal: true }).decode(list.stdout),
    expected.bytes,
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
      'Offline archive changed during inspection',
    )
    return { member, ...payload, archiveSha256: snapshot.sha256, ...identity }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill()
  }
}
