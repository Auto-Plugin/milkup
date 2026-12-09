import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { verifyCandidate } from '../../scripts/release/verify-candidate.mjs'

export async function installedDebReceipt(candidateDir, sourceSha, application) {
  assert.equal(process.platform, 'linux')
  const receipt = await verifyCandidate(candidateDir, sourceSha, 'linux-deb')
  const member = '/usr/bin/milkup-desktop'
  assert.equal(await realpath(application), await realpath(member))
  const installer = receipt.installer.path
  const field = (name) =>
    execFileSync('dpkg-deb', ['-f', installer, name], { encoding: 'utf8' }).trim()
  const name = field('Package')
  assert(['milkup', 'milkup-desktop'].includes(name))
  assert.equal(field('Architecture'), 'amd64')
  const version = field('Version')
  const query = (...args) => execFileSync('dpkg-query', args, { encoding: 'utf8' }).trim()
  assert.equal(query('-S', member), name + ': ' + member)
  assert.equal(
    query('-W', '-f=${Status} ${Version} ${Architecture}', name),
    'install ok installed ' + version + ' amd64',
  )
  const scratch = await mkdtemp(path.join(tmpdir(), 'milkup-deb-member-'))
  const hash = async (file) =>
    createHash('sha256')
      .update(await readFile(file))
      .digest('hex')
  try {
    execFileSync('dpkg-deb', ['-x', installer, scratch])
    const executableSha256 = await hash(application)
    assert.equal(executableSha256, await hash(path.join(scratch, 'usr/bin/milkup-desktop')))
    return { sourceSha, installer: receipt.installer, name, version, application, executableSha256 }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
