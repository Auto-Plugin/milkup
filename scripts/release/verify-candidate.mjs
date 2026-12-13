import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

// Schema 1 debs rely on system WebKitGTK. The archive hash alone cannot
// attest to a bundled engine or to a successful installation.
function checkSystemWebKitReceipt(receipt) {
  assert.equal(receipt.runtime, 'system-webkitgtk-4.1')
  const fields = [
    'schema',
    'status',
    'sourceSha',
    'version',
    'variant',
    'outerInstallerVersion',
    'architecture',
    'runtime',
    'channel',
    'installer',
    'signed',
    'releasePublished',
    'installedAcceptance',
    'rollbackAcceptance',
    'limitations',
  ]
  for (const key of Object.keys(receipt))
    assert(fields.includes(key), `Unexpected Linux candidate field: ${key}`)
  assert.deepEqual(Object.keys(receipt.installer).sort(), ['bytes', 'name', 'sha256'])
  if ('outerInstallerVersion' in receipt) assert.equal(receipt.outerInstallerVersion, null)
  assert.equal(receipt.installedAcceptance, 'not-run')
  assert.equal(receipt.rollbackAcceptance, 'not-run')
}

async function checkRuntimeReceipt(receipt) {
  const offline = receipt.variant === 'windows-offline'
  if (receipt.schema === 1 && !offline) {
    assert(
      !('bootstrapper' in receipt),
      'Bootstrapper member requires a version 2 standard receipt',
    )
    if (receipt.variant === 'linux-deb') checkSystemWebKitReceipt(receipt)
    if (receipt.variant === 'windows-standard') {
      assert(!('offlineRuntime' in receipt), 'Standard receipt contains an offline Runtime')
      if (receipt.runtime !== undefined) assert.equal(receipt.runtime, 'downloadBootstrapper')
    }
    return
  }

  // Offline manifests kept schema 1 when member proofs were added. Check archived
  // pre-pin packages with their frozen harness, never by omitting a current proof.
  if (offline) {
    assert.equal(receipt.schema, 1)
    assert.equal(receipt.runtime, 'offlineInstaller')
    assert(!('bootstrapper' in receipt), 'Offline receipt contains a bootstrapper')
  } else {
    assert.equal(receipt.schema, 2)
    assert.equal(receipt.variant, 'windows-standard')
    assert.equal(receipt.runtime, 'embedBootstrapper')
    assert(!('offlineRuntime' in receipt), 'Standard receipt contains an offline Runtime')
  }
  const pinFile = new URL(
    offline ? './windows-webview2-runtime.json' : './windows-webview2-bootstrapper.json',
    import.meta.url,
  )
  const stat = await lstat(pinFile)
  assert(stat.isFile() && stat.size <= 16384, 'Expected a bounded regular WebView2 pin file')
  const pin = JSON.parse(await readFile(pinFile, 'utf8'))
  assert(Number.isSafeInteger(pin.bytes) && pin.bytes > 0 && pin.bytes <= 512 * 1024 * 1024)
  assert.match(pin.sha256, /^[a-f0-9]{64}$/)
  // Tauri removes the X64 suffix from the offline installer inside NSIS.
  const name = offline
    ? 'MicrosoftEdgeWebView2RuntimeInstaller.exe'
    : new URL(pin.downloadUrl).pathname.split('/').at(-1)
  const member = offline ? receipt.offlineRuntime : receipt.bootstrapper
  assert(
    member && [name, '$TEMP\\' + name].includes(member.member),
    'Expected pinned WebView2 member',
  )
  assert.equal(member.bytes, pin.bytes)
  assert.equal(member.sha256, pin.sha256)
  assert.equal(member.archiveSha256, receipt.installer.sha256)
}

export async function verifyCandidate(directory, sha, variant) {
  assert.match(sha, /^[a-f0-9]{40}$/)
  assert.ok(['windows-standard', 'windows-offline', 'linux-deb'].includes(variant))
  const manifestFile = path.join(directory, 'manifest.json')
  const stat = await lstat(manifestFile)
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.size <= 16384)
  const receipt = JSON.parse(await readFile(manifestFile, 'utf8'))
  await checkRuntimeReceipt(receipt)
  assert.equal(receipt.status, 'built-not-installed')
  assert.equal(receipt.sourceSha, sha)
  assert.equal(receipt.variant, variant)
  assert.equal(receipt.architecture, 'x86_64')
  assert.equal(receipt.signed, false)
  assert.equal(receipt.releasePublished, false)
  assert.match(receipt.version, /^[0-9A-Za-z.+-]+$/)
  const extension = variant === 'linux-deb' ? '.deb' : '.exe'
  assert.equal(
    receipt.installer.name,
    `milkup-${receipt.version}-${variant}-${sha.slice(0, 12)}${extension}`,
  )
  const installer = path.join(directory, receipt.installer.name)
  const file = await lstat(installer)
  assert.ok(
    file.isFile() && !file.isSymbolicLink() && file.size > 0 && file.size <= 512 * 1024 * 1024,
  )
  assert.equal(file.size, receipt.installer.bytes)
  assert.match(receipt.installer.sha256, /^[a-f0-9]{64}$/)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(installer)) hash.update(chunk)
  assert.equal(hash.digest('hex'), receipt.installer.sha256)
  return { ...receipt, installer: { ...receipt.installer, path: installer } }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  assert.equal(process.argv.length, 5, 'Usage: verify-candidate.mjs directory sha variant')
  console.log(JSON.stringify(await verifyCandidate(...process.argv.slice(2)), null, 2))
}
