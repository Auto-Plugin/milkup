import assert from 'node:assert/strict'
import { test } from 'node:test'
import { nsisMainPlainMember, proveFirstNsisMarkerPatch } from './nsis-target-member-proof.mjs'

const root = 'Path = milkup-desktop.exe\nSize = 1048576\nPacked Size = '
const unknown = '__TAURI_BUNDLE_TYPE_VAR_UNK', nsis = '__TAURI_BUNDLE_TYPE_VAR_NSS'
const listing = (member, type='Nsis') => 'listing\n--\nType = ' + type + '\n----------\n' + member + '\n'
const makePe = () => {
  const b=Buffer.alloc(1024*1024,0)
  b.writeUInt16LE(0x5a4d,0); b.writeUInt32LE(0x80,0x3c)
  b.writeUInt32LE(0x4550,0x80); b.writeUInt16LE(0x8664,0x84); b.writeUInt16LE(0x20b,0x98)
  b.write(unknown,312); b.write(unknown,600); b.write(nsis,230)
  return b
}
test('typed NSIS technical listing requires one exact bounded root member',()=>{
  assert.equal(nsisMainPlainMember(listing('Path = $PLUGINSDIR\\tool.dll\nSize = 45\n\n'+root)),1048576)
  for(const bad of [
    listing(root,'PE'),
    listing(root+'\n\n'+root),
    listing(root.replace('milkup-desktop.exe','nested\\milkup-desktop.exe')),
    listing(root+'\n\n'+root.replace('milkup-desktop.exe','nested/MILKUP-DESKTOP.EXE')),
    listing(root.replace('milkup-desktop.exe','MILKUP-DESKTOP.EXE')),
    listing(root.replace('1048576','134217729')),
    listing(root.replace('1048576','')),
  ]) assert.throws(()=>nsisMainPlainMember(bad))
})
test('only first raw UNK marker must change and every other byte stays exact',()=>{
  const raw=makePe(), packed=Buffer.from(raw)
  packed.write(nsis,312)
  const proof=proveFirstNsisMarkerPatch(raw,packed)
  assert.equal(proof.markerOffset,312); assert.equal(proof.binaryBytes,raw.length)
  assert.notEqual(proof.rawBinarySha256,proof.packagedBinarySha256)
  const mutated=(at,value)=>{const output=Buffer.from(packed);output.write(value,at);return output}
  assert.throws(()=>proveFirstNsisMarkerPatch(raw,raw))
  assert.throws(()=>proveFirstNsisMarkerPatch(raw,mutated(600,nsis)))
  assert.throws(()=>proveFirstNsisMarkerPatch(raw,mutated(999,'unexpected')))
  assert.throws(()=>proveFirstNsisMarkerPatch(raw,packed.subarray(0,-1)))
  assert.throws(()=>proveFirstNsisMarkerPatch(raw,mutated(0,'XX')))
  const noRaw=Buffer.from(raw); noRaw.write(nsis,312); noRaw.write(nsis,600)
  assert.throws(()=>proveFirstNsisMarkerPatch(noRaw,packed))
})
