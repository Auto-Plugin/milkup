import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { copyFile, cp, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { verifyPinnedExtractor } from './in-app-probe/nsis-target-member-proof.mjs'

const pinFile = new URL('./windows-webview2-runtime.json', import.meta.url)
const verifyScript = fileURLToPath(new URL('./verify-microsoft-webview2.ps1', import.meta.url))
const cacheTreeDigest = '1f99b4685d7e34745ca234d4d424de211c27aabe6a708b05b9e34bb28ade4131'

// Tauri 2.11.4 resolves this Microsoft redirect even with a warm x64/<GUID> cache.
export async function resolveOfflineDownload(pin, fetchImpl = fetch) {
  const options = { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(30_000) }
  const redirect = await fetchImpl(pin.discoveryUrl, options)
  assert.ok(
    [301, 302, 303, 307, 308].includes(redirect.status),
    'Microsoft runtime discovery failed',
  )
  assert.equal(
    redirect.headers.get('location'),
    pin.downloadUrl,
    'Microsoft runtime changed; review the new object before updating the pin',
  )
  const response = await fetchImpl(pin.downloadUrl, options)
  assert.equal(response.status, 200, 'Pinned Microsoft runtime is unavailable')
  return pin.downloadUrl
}

async function getRuntime(pin, destination) {
  const input = process.env.MILKUP_WEBVIEW2_INSTALLER
  if (input) {
    const stat = await lstat(input)
    assert.ok(
      stat.isFile() && stat.size === pin.bytes,
      'Expected the pinned Microsoft installer file',
    )
    await copyFile(input, destination)
    return 'local-file'
  }
  const response = await fetch(pin.downloadUrl, {
    redirect: 'error',
    signal: AbortSignal.timeout(600_000),
  })
  assert.ok(response.status === 200 && response.body, 'Pinned runtime download failed')
  let size = 0
  const bounded = new Transform({
    transform(chunk, encoding, done) {
      size += chunk.length
      done(size > pin.bytes ? new Error('Runtime download exceeds pinned length') : null, chunk)
    },
  })
  await pipeline(response.body, bounded, createWriteStream(destination, { flags: 'wx' }))
  assert.equal(size, pin.bytes, 'Incomplete runtime download')
  return 'pinned-https'
}

async function stageNsis(input, destination) {
  // Digest of every path and file in official NSIS 3.11 plus the pinned Tauri 0.5.3 plugin.
  // Hash the staged copy so the compiler and plugins are exactly the bytes being verified.
  assert.ok((await lstat(input)).isDirectory(), 'NSIS cache must be a plain directory')
  await cp(input, destination, { recursive: true, force: false, errorOnExist: true })
  const rows = []
  async function walk(relative) {
    for (const entry of await readdir(path.join(destination, relative), { withFileTypes: true })) {
      const name = path.posix.join(relative, entry.name)
      if (entry.isDirectory()) await walk(name)
      else {
        assert.ok(entry.isFile(), 'Unexpected linked or special NSIS tool input')
        const digest = createHash('sha256')
          .update(await readFile(path.join(destination, name)))
          .digest('hex')
        rows.push([name, digest])
      }
    }
  }
  await walk('')
  rows.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const hash = createHash('sha256')
  for (const [name, digest] of rows) hash.update(name + ' ' + digest + '\n')
  assert.equal(
    hash.digest('hex'),
    cacheTreeDigest,
    'NSIS 3.11 and Tauri plugin tree differs from pinned inputs',
  )
}

export async function prepareOfflineRuntime(output, targetDir) {
  const pin = JSON.parse(await readFile(pinFile, 'utf8'))
  const extractor =
    process.env.MILKUP_7Z_EXE || path.join(process.env.ProgramFiles, '7-Zip', '7z.exe')
  await verifyPinnedExtractor(extractor)
  const downloadUrl = await resolveOfflineDownload(pin)
  const segments = new URL(downloadUrl).pathname.split('/')
  const [guid, name] = segments.slice(-2)
  assert.match(guid, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
  assert.equal(name, 'MicrosoftEdgeWebView2RuntimeInstallerX64.exe')
  const tools = path.join(targetDir, '.tauri')
  const cache = path.join(tools, 'x64', guid)
  await mkdir(cache, { recursive: true })
  const file = path.join(cache, name)
  const origin = await getRuntime(pin, file)
  const signature = JSON.parse(
    execFileSync(
      'pwsh.exe',
      ['-NoProfile', '-NonInteractive', '-File', verifyScript, '-RuntimePath', file],
      { encoding: 'utf8', windowsHide: true, timeout: 120_000 },
    ),
  )
  assert.equal(signature.verified, true, 'Microsoft runtime verifier did not attest success')
  assert.equal(signature.sha256, pin.sha256, 'Verified runtime differs from pin')
  assert.equal(signature.bytes, pin.bytes, 'Verified runtime size differs from pin')
  assert.equal(
    signature.timestamp.boundToPrimary,
    true,
    'Microsoft timestamp is not bound to the primary signature',
  )
  if (process.env.MILKUP_NSIS_DIR)
    await stageNsis(process.env.MILKUP_NSIS_DIR, path.join(tools, 'NSIS'))
  const evidence = {
    pin,
    origin,
    signature,
    cachePath: path.relative(output, file),
    nsisSource: process.env.MILKUP_NSIS_DIR ? 'verified-cache' : 'tauri-pinned-tool-download',
  }
  await writeFile(
    path.join(output, 'offline-runtime-input.json'),
    JSON.stringify(evidence, null, 2) + '\n',
  )
  return { pin, extractor }
}
