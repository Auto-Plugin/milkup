import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { verifyCandidate } from './verify-candidate.mjs'
test('installer receipt binds exact source, variant, file bytes, and local filename', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'milkup-receipt-'))
  const sha = 'a'.repeat(40),
    bytes = Buffer.from('fixture bytes, never an executable')
  const name = `milkup-2.0.0-beta.10-windows-standard-${sha.slice(0, 12)}.exe`
  const receipt = {
    schema: 1,
    status: 'built-not-installed',
    sourceSha: sha,
    variant: 'windows-standard',
    architecture: 'x86_64',
    signed: false,
    releasePublished: false,
    version: '2.0.0-beta.10',
    installer: {
      name,
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    },
  }
  const save = () => writeFile(path.join(dir, 'manifest.json'), JSON.stringify(receipt))
  try {
    await writeFile(path.join(dir, name), bytes)
    await save()
    assert.equal(
      (await verifyCandidate(dir, sha, 'windows-standard')).installer.path,
      path.join(dir, name),
    )
    await assert.rejects(verifyCandidate(dir, 'b'.repeat(40), 'windows-standard'))
    await assert.rejects(verifyCandidate(dir, sha, 'windows-offline'))
    await writeFile(path.join(dir, name), Buffer.alloc(bytes.length, 42))
    await assert.rejects(verifyCandidate(dir, sha, 'windows-standard'))
    await writeFile(path.join(dir, name), bytes)
    receipt.installer.name = '../outside.exe'
    await save()
    await assert.rejects(verifyCandidate(dir, sha, 'windows-standard'))
    receipt.installer.name = name
    receipt.installer.bytes++
    await save()
    await assert.rejects(verifyCandidate(dir, sha, 'windows-standard'))
    receipt.installer.bytes--
    await save()
    await rm(path.join(dir, name))
    await symlink(path.join(dir, 'manifest.json'), path.join(dir, name))
    await assert.rejects(verifyCandidate(dir, sha, 'windows-standard'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('embedded standard receipt binds the pinned member and outer installer; historical receipts remain readable', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'milkup-bootstrapper-receipt-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sourceSha = 'a'.repeat(40),
    variant = 'windows-standard',
    version = '2.0.0-beta.10'
  const content = Buffer.from('synthetic archive receipt')
  const sha256 = createHash('sha256').update(content).digest('hex')
  const name = 'milkup-' + version + '-' + variant + '-' + sourceSha.slice(0, 12) + '.exe'
  const pin = JSON.parse(
    await readFile(new URL('./windows-webview2-bootstrapper.json', import.meta.url)),
  )
  const bootstrapper = {
    member: '$TEMP\\MicrosoftEdgeWebview2Setup.exe',
    bytes: pin.bytes,
    sha256: pin.sha256,
    archiveSha256: sha256,
  }
  const receipt = {
    schema: 2,
    status: 'built-not-installed',
    sourceSha,
    variant,
    version,
    signed: false,
    releasePublished: false,
    architecture: 'x86_64',
    runtime: 'embedBootstrapper',
    installer: { name, bytes: content.length, sha256 },
    bootstrapper,
  }
  const check = async (data) => {
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(data))
    return verifyCandidate(dir, sourceSha, variant)
  }
  await writeFile(path.join(dir, name), content)
  assert.equal((await check(receipt)).bootstrapper.sha256, pin.sha256)
  for (const invalid of [
    { schema: 1 },
    { runtime: 'downloadBootstrapper' },
    { bootstrapper: null },
    { offlineRuntime: {} },
    { bootstrapper: { ...bootstrapper, member: 'MicrosoftEdgeWebView2RuntimeInstaller.exe' } },
    { bootstrapper: { ...bootstrapper, bytes: pin.bytes + 1 } },
    { bootstrapper: { ...bootstrapper, sha256: sha256 } },
    { bootstrapper: { ...bootstrapper, archiveSha256: pin.sha256 } },
  ])
    await assert.rejects(check({ ...receipt, ...invalid }))
  const legacy = { ...receipt, schema: 1, runtime: 'downloadBootstrapper' }
  delete legacy.bootstrapper
  assert.equal((await check(legacy)).runtime, 'downloadBootstrapper')
})

test('Linux schema 1 identifies a system WebKit candidate only', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'milkup-linux-receipt-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sourceSha = 'a'.repeat(40),
    variant = 'linux-deb',
    version = '2.0.0-beta.10'
  const content = Buffer.from('synthetic receipt fixture, not an installable package')
  const sha256 = createHash('sha256').update(content).digest('hex')
  const name = `milkup-${version}-${variant}-${sourceSha.slice(0, 12)}.deb`
  const receipt = {
    schema: 1,
    status: 'built-not-installed',
    sourceSha,
    variant,
    version,
    architecture: 'x86_64',
    runtime: 'system-webkitgtk-4.1',
    channel: { configured: false, channel: 'beta' },
    installer: { name, bytes: content.length, sha256 },
    signed: false,
    releasePublished: false,
    installedAcceptance: 'not-run',
    rollbackAcceptance: 'not-run',
    limitations: ['Requires system WebKitGTK'],
  }
  const check = async (changes) => {
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ ...receipt, ...changes }))
    return verifyCandidate(dir, sourceSha, variant)
  }
  await writeFile(path.join(dir, name), content)
  assert.equal((await check({ outerInstallerVersion: null })).runtime, receipt.runtime)
  // Earlier builds omitted the Windows-only version field.
  assert.equal((await check({})).installer.sha256, sha256)
  for (const invalid of [
    { schema: 2 },
    { runtime: undefined },
    { runtime: null },
    { runtime: 'private-webkitgtk-2.54.4' },
    { runtime: 'offlineInstaller' },
    { bootstrapper: null },
    { offlineRuntime: {} },
    { privateRuntime: { sha256 } },
    { installer: { ...receipt.installer, runtime: 'private' } },
    { outerInstallerVersion: version },
    { installedAcceptance: 'passed' },
    { rollbackAcceptance: 'passed' },
  ])
    await assert.rejects(check(invalid), JSON.stringify(invalid))
})
