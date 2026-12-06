// Read-only, archive-derived provenance for the exact unsigned Windows test package.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const limit = 128 * 1024 * 1024
const memberName = 'milkup-desktop.exe'
const unknown = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_UNK')
const nsis = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_NSS')
const sha = b => createHash('sha256').update(b).digest('hex')
const key = file => process.platform === 'win32' ? file.toLowerCase() : file

async function boundedPlainFile(file, maxBytes) {
  assert.equal(file, path.normalize(file), 'Expected canonical input path')
  assert(path.isAbsolute(file), 'Expected absolute input path')
  const info = await lstat(file)
  assert(info.isFile() && !info.isSymbolicLink() && info.size > 0 && info.size <= maxBytes,
    'Expected bounded regular input')
  assert(key(await realpath(file)) === key(file), 'Linked input not admitted')
  const bytes = await readFile(file)
  assert.equal(bytes.length, info.size, 'Input length changed')
  return bytes
}

export function nsisMainPlainMember(listing) {
  assert(typeof listing === 'string' && Buffer.byteLength(listing) < 128 * 1024,
    'Bounded 7-Zip technical listing required')
  const archiveSeparator = '\n----------\n'
  const parts = listing.replace(/\r\n/g,'\n').split(archiveSeparator)
  assert.equal(parts.length, 2, 'Expected one 7-Zip archive member listing')
  assert.equal(parts[0].split('\n').filter(l => l === 'Type = Nsis').length, 1,
    'Expected an actual NSIS archive')
  let selected = null, entries = 0
  for (const block of parts[1].trim().split(/\n{2,}/)) {
    const lines = block.split('\n')
    const names = lines.filter(l => l.startsWith('Path = '))
    assert.equal(names.length, 1, 'Ambiguous 7-Zip member')
    const name = names[0].slice('Path = '.length)
    assert(++entries <= 128 && name.length > 0 && name.length < 1024, 'Unexpected member list')
    if (name.split(/[\\/]/).at(-1).toLowerCase() !== memberName) continue
    assert(name === memberName && selected === null, 'Non-unique or unexpected executable member')
    const sizes = lines.filter(l => l.startsWith('Size = '))
    assert.equal(sizes.length, 1, 'Expected one executable size')
    assert.match(sizes[0], /^Size = [1-9][0-9]{0,8}$/)
    selected = Number(sizes[0].slice('Size = '.length))
    assert(selected >= 1024 * 1024 && selected <= limit, 'Executable member size outside budget')
  }
  assert(selected !== null, 'Expected root executable member')
  return selected
}

const runtimeName = 'MicrosoftEdgeWebView2RuntimeInstaller.exe'
export function proveBaseRuntimeLayout(listing, variant) {
  const mainBytes = nsisMainPlainMember(listing)
  assert(['windows-standard','windows-offline'].includes(variant))
  const entries = listing.replace(/\r\n/g,'\n').split('\n----------\n')[1].trim().split(/\n{2,}/)
  const runtime = entries.filter(row => {
    const member = row.split('\n').find(line=>line.startsWith('Path = ')).slice(7)
    return member.split(/[\\/]/).at(-1).toLowerCase() === runtimeName.toLowerCase()
  })
  if (variant==='windows-standard') {
    assert.equal(runtime.length,0,'Standard base must not carry offline Runtime')
    return {mainBytes, embeddedRuntimeBytes:null}
  }
  assert.equal(runtime.length,1,'Offline base needs one embedded Runtime installer')
  const row=runtime[0].split('\n')
  const name=row.find(line=>line.startsWith('Path = ')).slice(7)
  assert(name===runtimeName || name==='$TEMP\\'+runtimeName,'Unexpected path to embedded Runtime')
  const sizes=row.filter(l=>l.startsWith('Size = '))
  assert.equal(sizes.length,1)
  assert.match(sizes[0],/^Size = [1-9][0-9]{0,8}$/)
  const embeddedRuntimeBytes=Number(sizes[0].slice(7))
  assert(embeddedRuntimeBytes>=128*1024*1024 && embeddedRuntimeBytes<=512*1024*1024,
    'Unexpected embedded Runtime size')
  return {mainBytes, embeddedRuntimeBytes}
}

async function hashPlainArchive(file,maxBytes) {
  assert(path.isAbsolute(file) && path.normalize(file)===file,'Expected absolute normalized archive')
  const info=await lstat(file)
  assert(info.isFile() && !info.isSymbolicLink() && info.size>0 && info.size<=maxBytes &&
    key(await realpath(file))===key(file),'Expected bounded plain archive')
  const hash=createHash('sha256')
  let bytes=0
  for await (const chunk of createReadStream(file)) {
    bytes+=chunk.length
    assert(bytes<=info.size,'Archive grew during read')
    hash.update(chunk)
  }
  assert.equal(bytes,info.size)
  return {bytes,sha256:hash.digest('hex')}
}

export async function proveBaseNsisLayout({archive, extractor, outerSha256, variant}) {
  assert.match(outerSha256,/^[a-f0-9]{64}$/)
  assert(['windows-standard','windows-offline'].includes(variant))
  const extractorIdentity=await verifyPinnedExtractor(extractor)
  const max=variant==='windows-offline'?512*1024*1024:32*1024*1024
  const snapshot=await hashPlainArchive(archive,max)
  assert(snapshot.sha256===outerSha256,'Base archive differs from exact receipt')
  const list=callArchiveTool(extractor,['l','-slt','-sccUTF-8','-bd','--',archive],128*1024)
  const layout=proveBaseRuntimeLayout(new TextDecoder('utf-8',{fatal:true}).decode(list),variant)
  assert.deepEqual(await hashPlainArchive(archive,max),snapshot,'Base archive changed during inspection')
  // A member list proves packaging only, not provisioning or signature validity.
  return {schema:1,variant,outerSha256,archiveBytes:snapshot.bytes,...layout,...extractorIdentity}
}

function assertAmd64PE(bytes) {
  assert(Buffer.isBuffer(bytes) && bytes.length >= 1024 * 1024 && bytes.length <= limit)
  assert.equal(bytes.readUInt16LE(0), 0x5a4d, 'MZ header missing')
  const pe = bytes.readUInt32LE(0x3c)
  assert(pe >= 0x40 && pe + 26 <= bytes.length, 'Broken PE header offset')
  assert.equal(bytes.readUInt32LE(pe), 0x4550, 'PE signature missing')
  assert.equal(bytes.readUInt16LE(pe + 4), 0x8664, 'Not Windows x64')
  assert.equal(bytes.readUInt16LE(pe + 24), 0x20b, 'Not PE32+')
}

// Tauri CLI 2.11.4 tauri-bundler::bundle_project temporarily rewrites only
// the first marker before File includes the bytes, then restores the raw PE.
// Compare every byte, not a PE-section heuristic or a rewritten acceptance hash.
export function proveFirstNsisMarkerPatch(raw, payload) {
  assertAmd64PE(raw)
  assertAmd64PE(payload)
  const offset = raw.indexOf(unknown)
  assert(offset >= 0 && unknown.length === nsis.length, 'Raw PE lacks the Tauri marker')
  assert(raw.length === payload.length &&
    raw.subarray(0,offset).equals(payload.subarray(0,offset)) &&
    payload.subarray(offset, offset+nsis.length).equals(nsis) &&
    raw.subarray(offset+unknown.length).equals(payload.subarray(offset+nsis.length)),
    'Packaged PE differs beyond exact first Tauri NSIS marker substitution')
  return { markerOffset:offset, binaryBytes:payload.length,
    rawBinarySha256:sha(raw), packagedBinarySha256:sha(payload) }
}

function callArchiveTool(extractor, args, maxBuffer) {
  const r = spawnSync(extractor, args, { windowsHide:true, shell:false, timeout:45000,
    encoding:null, stdio:['ignore','pipe','pipe'], maxBuffer })
  assert(r.status === 0 && r.signal === null && !r.error &&
    Buffer.isBuffer(r.stdout) && r.stderr.length === 0, 'Read-only 7-Zip inspection failed')
  return r.stdout
}

export async function verifyPinnedExtractor(extractor) {
  const binSha256 = sha(await boundedPlainFile(extractor, 8 * 1024 * 1024))
  const dllSha256 = sha(await boundedPlainFile(path.join(path.dirname(extractor),'7z.dll'), 8*1024*1024))
  assert(binSha256 === 'dc0493429fe28136fcb177a0e77c9875cbb3b0bff5f2f8eeba4df302e98cef76' &&
    dllSha256 === '500db9eb17f3c21b729ba41dd02ecfe1823da05028c7e4ba129084cc74cc364e',
    'Pinned official 7-Zip 26.06 bytes not present')
  return { sevenZipSha256:binSha256, sevenZipDllSha256:dllSha256 }
}

export async function proveTargetNsisMember({ archive, raw, extractor, outerSha256 }) {
  assert.match(outerSha256, /^[a-f0-9]{64}$/)
  const extractorIdentity = await verifyPinnedExtractor(extractor)
  const productArchive = await boundedPlainFile(archive, 32 * 1024 * 1024)
  assert(sha(productArchive) === outerSha256, 'NSIS archive differs from exact target receipt')
  const rawBytes = await boundedPlainFile(raw, limit)
  const list = callArchiveTool(extractor, ['l','-slt','-sccUTF-8','-bd','--',archive], 128*1024)
  const memberBytes = nsisMainPlainMember(new TextDecoder('utf-8',{fatal:true}).decode(list))
  assert(memberBytes === rawBytes.length, 'Listed executable differs in size from raw Cargo PE')
  // -so emits only the chosen member into a bounded pipe, not to any archive-supplied path.
  // -spd disables pattern matching; -- protects the verified input from option parsing.
  const payload = callArchiveTool(extractor,
    ['x','-so','-spd','-sccUTF-8','-bd','-bso0','-bsp0','-bse2','--',archive,memberName],
    memberBytes + 4096)
  assert.equal(payload.length, memberBytes, 'Extracted executable differs from listing')
  assert(sha(await boundedPlainFile(archive, 32*1024*1024)) === outerSha256,
    'Target archive changed during inspection')
  return {schema:1, transform:'tauri-2.11.4-exact-first-nsis-marker', member:memberName,
    outerSha256, ...extractorIdentity,
    ...proveFirstNsisMarkerPatch(rawBytes,payload)}
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const env = process.env
    assert(process.platform === 'win32' && env.GITHUB_ACTIONS === 'true' &&
      env.RUNNER_ENVIRONMENT === 'github-hosted' && env.RUNNER_OS === 'Windows' &&
      env.GITHUB_REPOSITORY === 'Auto-Plugin/milkup' && env.GITHUB_REF === 'refs/heads/v2' &&
      env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_RUN_ATTEMPT === '1' &&
      env.GITHUB_WORKFLOW_REF === 'Auto-Plugin/milkup/.github/workflows/windows-v2-in-app-upgrade-probe.yml@refs/heads/v2')
    assert.match(env.ProgramFiles ?? '', /^[A-Za-z]:\\Program Files$/)
    const extractor = path.join(env.ProgramFiles,'7-Zip','7z.exe')
    const args = process.argv.slice(2)
    if (args.length === 1 && args[0] === '--verify-extractor') {
      await verifyPinnedExtractor(extractor)
      console.log('Exact official 7-Zip 26.06 extractor verified without installation')
    } else if (args[0]==='--base-layout') {
      const [,,outerSha256,variant]=args
      assert.equal(args.length,4)
      console.log(JSON.stringify(await proveBaseNsisLayout({archive:args[1], extractor, outerSha256, variant})))
    } else {
      const [archive,raw,outerSha256,...rest] = args
      assert.deepEqual(rest,[])
      console.log(JSON.stringify(await proveTargetNsisMember({ archive,raw,extractor,outerSha256 })))
    }
  } catch (error) {
    const failures = new Map([
      ['NSIS archive differs from exact target receipt','archive-receipt-mismatch'],
      ['Listed executable differs in size from raw Cargo PE','raw-member-length-mismatch'],
      ['Packaged PE differs beyond exact first Tauri NSIS marker substitution','unexplained-binary-difference'],
      ['Raw PE lacks the Tauri marker','raw-marker-missing'],
      ['Pinned official 7-Zip 26.06 bytes not present','extractor-identity-mismatch'],
    ])
    // No raw tool output, paths, process details, exceptions, or archive contents.
    console.error('NSIS package witness refused: ' + (failures.get(error?.message) ?? 'input-or-extractor-check-failed'))
    process.exitCode = 1
  }
}
