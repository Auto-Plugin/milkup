import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyCandidate } from '../../scripts/release/verify-candidate.mjs'

const privateVariant = 'linux-deb-private'
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const digest = /^[0-9a-f]{64}$/
const toolsEnv = { PATH: '/usr/bin:/bin', LC_ALL: 'C' }

export function installedDebOptions(variant = 'linux-deb', manifestSha256) {
  assert(['linux-deb', privateVariant].includes(variant), 'Unexpected Linux candidate variant')
  if (variant === privateVariant) {
    assert.match(manifestSha256 ?? '', digest, 'Independent private manifest SHA-256 required')
  } else {
    assert.equal(manifestSha256, undefined, 'Private manifest requires linux-deb-private')
  }
  return { variant, manifestSha256 }
}

function runVerifier(script, args) {
  return JSON.parse(
    execFileSync(
      '/usr/bin/python3',
      ['-I', '-B', fileURLToPath(new URL(script, import.meta.url)), ...args],
      {
        encoding: 'utf8',
        env: toolsEnv,
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    ),
  )
}

function bindingArgs(directory, sourceSha, manifestSha256) {
  return [
    '--directory',
    path.resolve(directory),
    '--sha',
    sourceSha,
    '--manifest-sha',
    manifestSha256,
  ]
}

async function privateReceipt(directory, sourceSha, manifestSha256) {
  // The digest comes from the independent build record. Never select a verifier
  // or executable from the candidate or infer the requested variant from it.
  const file = path.join(directory, 'manifest.json')
  const stat = await lstat(file)
  assert(stat.isFile() && stat.size > 0 && stat.size <= 65536, 'Private manifest size or type')
  const raw = await readFile(file)
  assert.equal(sha256(raw), manifestSha256, 'Private manifest digest mismatch')
  const receipt = JSON.parse(raw)
  assert.equal(receipt.schema, 3)
  assert.equal(receipt.sourceSha, sourceSha)
  assert.equal(receipt.variant, privateVariant)
  assert.match(receipt.version, /^[0-9A-Za-z.+-]+$/)
  const name = `milkup-${receipt.version}-${privateVariant}-${sourceSha.slice(0, 12)}.deb`
  assert.equal(receipt.installer.name, name)
  const result = runVerifier('../../scripts/release/private_webkit.py', [
    'verify',
    ...bindingArgs(directory, sourceSha, manifestSha256),
    '--installed',
  ])
  assert.equal(result.installedBytesChecked, true)
  assert.equal(result.nativePdfTested, false)
  assert.equal(result.sourceSha, sourceSha)
  assert.equal(result.manifestSHA256, manifestSha256)
  assert.equal(result.variant, privateVariant)
  assert.equal(result.version, receipt.version)
  assert.equal(result.deb, receipt.installer.sha256)
  assert.equal(result.installSHA256, receipt.installSHA256)
  assert.equal(result.identitySHA256, receipt.binding['identity.json'])
  assert.match(result.appELFSHA256, digest)
  return {
    version: receipt.version,
    installer: { ...receipt.installer, path: path.resolve(directory, name) },
    privateWebKit: result,
  }
}

export async function installedDebReceipt(candidateDir, sourceSha, application, options = {}) {
  assert.equal(process.platform, 'linux')
  assert.match(sourceSha, /^[0-9a-f]{40}$/)
  const { variant, manifestSha256 } = installedDebOptions(options.variant, options.manifestSha256)
  const receipt =
    variant === privateVariant
      ? await privateReceipt(candidateDir, sourceSha, manifestSha256)
      : await verifyCandidate(candidateDir, sourceSha, 'linux-deb')
  const member = '/usr/bin/milkup-desktop'
  assert.equal(await realpath(application), await realpath(member))
  const installer = receipt.installer.path
  const field = (name) =>
    execFileSync('dpkg-deb', ['-f', installer, name], { encoding: 'utf8', env: toolsEnv }).trim()
  const name = field('Package')
  assert(['milkup', 'milkup-desktop'].includes(name))
  assert.equal(field('Architecture'), 'amd64')
  const version = field('Version')
  assert.equal(version, receipt.version)
  const query = (...args) =>
    execFileSync('dpkg-query', args, { encoding: 'utf8', env: toolsEnv }).trim()
  assert.equal(query('-S', member), name + ': ' + member)
  assert.equal(
    query('-W', '-f=${Status} ${Version} ${Architecture}', name),
    'install ok installed ' + version + ' amd64',
  )
  const executableSha256 = sha256(await readFile(application))
  const record = {
    sourceSha,
    installer: receipt.installer,
    name,
    version,
    application,
    executableSha256,
  }
  if (variant === privateVariant) {
    // verify_payload streamed the entire deb including the executable. Compare
    // its bound member digest here without unpacking a second copy of WebKit.
    assert.equal(name, 'milkup')
    assert.equal(executableSha256, receipt.privateWebKit.appELFSHA256)
    return { ...record, variant, privateWebKit: receipt.privateWebKit }
  }
  const scratch = await mkdtemp(path.join(tmpdir(), 'milkup-deb-member-'))
  try {
    execFileSync('dpkg-deb', ['-x', installer, scratch], { env: toolsEnv })
    assert.equal(
      executableSha256,
      sha256(await readFile(path.join(scratch, 'usr/bin/milkup-desktop'))),
    )
    return record
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

export function observePrivateWebKit(installed, owner) {
  const { installer, sourceSha, privateWebKit } = installed
  assert.equal(installed.variant, privateVariant)
  assert(owner && Number.isSafeInteger(owner.pid) && owner.pid > 1)
  assert.match(owner.start, /^[1-9][0-9]*$/)
  const observed = runVerifier('./private_webkit_maps.py', [
    ...bindingArgs(path.dirname(installer.path), sourceSha, privateWebKit.manifestSHA256),
    '--owner',
    String(owner.pid),
    '--start',
    owner.start,
  ])
  assert.equal(observed.owner.pid, owner.pid)
  assert.equal(String(observed.owner.start), owner.start)
  assert.equal(observed.owner.sha256, installed.executableSha256)
  assert.equal(observed.sourceSha, sourceSha)
  assert.equal(observed.manifestSHA256, privateWebKit.manifestSHA256)
  assert(Array.isArray(observed.webProcesses) && observed.webProcesses.length > 0)
  assert.equal(observed.nativePdfTested, false)
  return observed
}
