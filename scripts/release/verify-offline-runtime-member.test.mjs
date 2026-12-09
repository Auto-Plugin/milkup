import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import test from 'node:test'
import {
  bootstrapperName,
  offlineRuntimeMember,
  windowsRuntimeMember,
  verifyWindowsRuntimeMember,
  verifyOfflineRuntimeMember,
  verifyRuntimeStream,
} from './verify-offline-runtime-member.mjs'

const name = 'MicrosoftEdgeWebView2RuntimeInstaller.exe'
const nested = '$TEMP\\' + name
const bytes = 294666976
function listing(...members) {
  return (
    '--\r\nType = Nsis\r\n----------\r\nPath = milkup-desktop.exe\r\nSize = 25509376\r\n\r\n' +
    members.map((member) => 'Path = ' + member + '\r\nSize = ' + bytes).join('\r\n\r\n') +
    '\r\n'
  )
}

test('retains the exact root or $TEMP runtime path after validating the full NSIS listing', () => {
  for (const member of [name, nested])
    assert.equal(offlineRuntimeMember(listing(member), bytes), member)
})

test('rejects ambiguous or absent members, wrong path, listing type and declared size', () => {
  for (const members of [
    [],
    [name, nested],
    [nested, nested],
    ['other\\' + name],
    ['$TEMP\\' + name.toUpperCase()],
  ]) {
    assert.throws(() => offlineRuntimeMember(listing(...members), bytes))
  }
  assert.throws(() => offlineRuntimeMember(listing(nested), bytes + 1))
  assert.throws(() =>
    offlineRuntimeMember(listing(nested).replace('Type = Nsis', 'Type = zip'), bytes),
  )
})

test('compares the exact bytes streamed out of the archive against the verified runtime digest', async () => {
  const original = Buffer.from('signed input')
  const expected = {
    bytes: original.length,
    sha256: createHash('sha256').update(original).digest('hex'),
  }
  const stream = (parts) => Readable.from(parts)
  assert.deepEqual(
    await verifyRuntimeStream(stream([original.subarray(0, 3), original.subarray(3)]), expected),
    expected,
  )
  await assert.rejects(verifyRuntimeStream(stream([original.subarray(1)]), expected), /shorter/)
  await assert.rejects(
    verifyRuntimeStream(stream([original, Buffer.from('!')]), expected),
    /exceeds/,
  )
  await assert.rejects(
    verifyRuntimeStream(stream([Buffer.alloc(expected.bytes)]), expected),
    /differs/,
  )
})

test('refuses absent or malformed expected identity before opening the extractor or archive', async () => {
  await assert.rejects(verifyOfflineRuntimeMember('', '', null), /verified offline runtime size/)
  await assert.rejects(verifyOfflineRuntimeMember('', '', { bytes, sha256: 'unknown' }), /match/)
  await assert.rejects(
    verifyOfflineRuntimeMember('relative.exe', '', { bytes, sha256: '0'.repeat(64) }),
    /canonical archive path/,
  )
})

test('standard NSIS must contain exactly the pinned small bootstrapper and no full runtime', async () => {
  const size = 1994464
  const small = (member) => listing(member).replace(String(bytes), String(size))
  for (const member of [bootstrapperName, '$TEMP\\' + bootstrapperName]) {
    assert.equal(windowsRuntimeMember(small(member), size, 'embedBootstrapper'), member)
  }
  for (const wrong of [
    listing(),
    listing(name),
    listing(bootstrapperName, bootstrapperName),
    small('other\\' + bootstrapperName),
    small(bootstrapperName.toUpperCase()),
    listing(bootstrapperName, nested).replace(String(bytes), String(size)),
    small(bootstrapperName).replace(String(size), '12345'),
  ])
    assert.throws(() => windowsRuntimeMember(wrong, size, 'embedBootstrapper'))
  assert.throws(() =>
    windowsRuntimeMember(listing(name, bootstrapperName), bytes, 'offlineInstaller'),
  )
  await assert.rejects(
    verifyWindowsRuntimeMember('', '', { bytes }, 'embedBootstrapper'),
    /bootstrapper size/,
  )
})
