import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdtemp, readFile, writeFile, rm, symlink } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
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

async function embeddedFixture(t, variant) {
  const dir = await mkdtemp(path.join(tmpdir(), 'milkup-webview2-receipt-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sourceSha = 'a'.repeat(40)
  const version = '2.0.0-beta.10'
  const content = Buffer.from('synthetic archive receipt')
  const sha256 = createHash('sha256').update(content).digest('hex')
  const name = 'milkup-' + version + '-' + variant + '-' + sourceSha.slice(0, 12) + '.exe'
  const offline = variant === 'windows-offline'
  const key = offline ? 'offlineRuntime' : 'bootstrapper'
  const pinFile = offline ? 'windows-webview2-runtime.json' : 'windows-webview2-bootstrapper.json'
  const pin = JSON.parse(await readFile(new URL(pinFile, import.meta.url)))
  const member = {
    member: offline
      ? '$TEMP\\MicrosoftEdgeWebView2RuntimeInstaller.exe'
      : '$TEMP\\MicrosoftEdgeWebview2Setup.exe',
    bytes: pin.bytes,
    sha256: pin.sha256,
    archiveSha256: sha256,
  }
  const receipt = {
    schema: offline ? 1 : 2,
    status: 'built-not-installed',
    sourceSha,
    variant,
    version,
    signed: false,
    releasePublished: false,
    architecture: 'x86_64',
    runtime: offline ? 'offlineInstaller' : 'embedBootstrapper',
    installer: { name, bytes: content.length, sha256 },
    [key]: member,
  }
  const check = async (data, verify = verifyCandidate) => {
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(data))
    return verify(dir, sourceSha, variant)
  }
  await writeFile(path.join(dir, name), content)
  return { check, receipt, member, key, pinFile }
}

for (const variant of ['windows-standard', 'windows-offline']) {
  test(variant + ' binds the exact embedded WebView2 member and outer installer', async (t) => {
    const { check, receipt, member, key } = await embeddedFixture(t, variant)
    const offline = variant === 'windows-offline'
    assert.equal((await check(receipt))[key].sha256, member.sha256)
    const root = { ...member, member: member.member.slice('$TEMP\\'.length) }
    assert.deepEqual((await check({ ...receipt, [key]: root }))[key], root)
    for (const invalid of [
      { schema: offline ? 2 : 1 },
      { runtime: 'downloadBootstrapper' },
      { runtime: undefined },
      { [key]: null },
      { [key]: undefined },
      { [offline ? 'bootstrapper' : 'offlineRuntime']: {} },
    ])
      await assert.rejects(check({ ...receipt, ...invalid }))
    for (const invalid of [
      {
        member: offline
          ? 'MicrosoftEdgeWebview2Setup.exe'
          : 'MicrosoftEdgeWebView2RuntimeInstaller.exe',
      },
      { member: 'MicrosoftEdgeWebView2RuntimeInstallerX64.exe' },
      { member: 'other\\' + root.member },
      { bytes: member.bytes + 1 },
      { sha256: receipt.installer.sha256 },
      { archiveSha256: member.sha256 },
    ])
      await assert.rejects(check({ ...receipt, [key]: { ...member, ...invalid } }))
  })
}

test('legacy download receipts remain readable only for the standard package', async (t) => {
  const { check, receipt } = await embeddedFixture(t, 'windows-standard')
  const legacy = { ...receipt, schema: 1, runtime: 'downloadBootstrapper' }
  delete legacy.bootstrapper
  assert.equal((await check(legacy)).runtime, 'downloadBootstrapper')
  await assert.rejects(check({ ...legacy, offlineRuntime: {} }))
  await assert.rejects(check({ ...legacy, runtime: 'embedBootstrapper' }))
})

test('offline schema 1 cannot omit or reuse a previous runtime receipt', async (t) => {
  const { check, receipt, member } = await embeddedFixture(t, 'windows-offline')
  const missing = { ...receipt }
  delete missing.offlineRuntime
  await assert.rejects(check(missing), /pinned WebView2 member/)
  await assert.rejects(check({ ...missing, runtime: undefined }))
  const previous = {
    ...member,
    bytes: 294666976,
    sha256: 'e5b687c6ac28691e4d367f2f697e702f387cac7d41c3eacb28a81af1661ad81b',
  }
  await assert.rejects(check({ ...receipt, offlineRuntime: previous }))
})

test('the isolated repair verifier can read both pins using only staged files', async (t) => {
  const stage = await mkdtemp(path.join(tmpdir(), 'milkup-verifier-stage-'))
  t.after(() => rm(stage, { recursive: true, force: true }))
  const script = await readFile(
    new URL('./run-repair-health-standard.ps1', import.meta.url),
    'utf8',
  )
  const list = script.match(/^\s*\$files=@\(([^)]+)\)/m)
  assert(list, 'Expected the isolated repair staging list')
  for (const [, leaf] of list[1].matchAll(/'scripts\/release\/([^'/]+)'/g)) {
    if (leaf === 'verify-candidate.mjs' || leaf.startsWith('windows-webview2-'))
      await copyFile(new URL(leaf, import.meta.url), path.join(stage, leaf))
  }
  const staged = await import(pathToFileURL(path.join(stage, 'verify-candidate.mjs')).href)
  for (const variant of ['windows-standard', 'windows-offline']) {
    const { check, receipt, pinFile, key } = await embeddedFixture(t, variant)
    const verify = staged.verifyCandidate
    assert.deepEqual((await check(receipt, verify))[key], receipt[key])
    const pin = path.join(stage, pinFile)
    await writeFile(pin, '{}')
    await assert.rejects(check(receipt, verify))
    await rm(pin)
    await assert.rejects(check(receipt, verify), { code: 'ENOENT' })
  }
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
