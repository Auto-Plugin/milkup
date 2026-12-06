import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { digestBoundedInstaller, packagingPhase } from './legacy-pe-launcher.mjs'
import { proveBaseRuntimeLayout } from './nsis-target-member-proof.mjs'
import { projectEvidence } from './safe-upgrade-diagnostics.mjs'

const base='f356161af80534cb6ca8f2c18bcbc98d484757d5'
test('old standard and offline build from exact same product source; update never uses offline variant',()=>{
  assert.deepEqual(packagingPhase('stock',base),{ checkout:'stock', variant:'windows-standard',version:'2.0.0-beta.10',limit:32*1024*1024 })
  assert.deepEqual(packagingPhase('stock-offline',base),{ checkout:'stock', variant:'windows-offline',version:'2.0.0-beta.10',limit:512*1024*1024 })
  assert.equal(packagingPhase('target','1'.repeat(40)).variant,'windows-standard')
  assert.throws(()=>packagingPhase('target',base))
  assert.throws(()=>packagingPhase('stock-offline','1'.repeat(40)))
  assert.throws(()=>packagingPhase('target-offline','1'.repeat(40)))
})
test('large-candidate receipt helper hashes streamed bytes and enforces stated upper bound',async()=>{
  const dir=await realpath(await mkdtemp(path.join(tmpdir(),'milkup-matrix-digest-')))
  try {
    const file=path.join(dir,'synthetic.inert')
    const bytes=Buffer.alloc(300001,51)
    await writeFile(file,bytes,{flag:'wx'})
    const hash=createHash('sha256').update(bytes).digest('hex')
    assert.deepEqual(await digestBoundedInstaller(file,bytes.length),{bytes:bytes.length,sha256:hash})
    await assert.rejects(digestBoundedInstaller(file,bytes.length-1))
  } finally { await rm(dir,{recursive:true,force:true}) }
})
const main='Path = milkup-desktop.exe\nSize = 25455104\nPacked Size = '
const runtime='Path = $TEMP\\MicrosoftEdgeWebView2RuntimeInstaller.exe\nSize = 294666976'
const listing = (members) => '--\nType = Nsis\n----------\n' + members.join('\n\n') + '\n'
test('only the offline base carries the unique embedded installer; contents do not claim provisioning',()=>{
  assert.deepEqual(proveBaseRuntimeLayout(listing([main]),'windows-standard'),{mainBytes:25455104,embeddedRuntimeBytes:null})
  assert.deepEqual(proveBaseRuntimeLayout(listing([main,runtime]),'windows-offline'),{mainBytes:25455104,embeddedRuntimeBytes:294666976})
  assert.throws(()=>proveBaseRuntimeLayout(listing([main]),'windows-offline'))
  assert.throws(()=>proveBaseRuntimeLayout(listing([main,runtime]),'windows-standard'))
  assert.throws(()=>proveBaseRuntimeLayout(listing([main,runtime,runtime]),'windows-offline'))
  assert.throws(()=>proveBaseRuntimeLayout(listing([main,runtime.replace('$TEMP\\','other\\')]),'windows-offline'))
  assert.throws(()=>proveBaseRuntimeLayout(listing([main,runtime.replace('294666976','1')]),'windows-offline'))
})
test('runtime-present report is scoped, never claims missing-runtime or no external network',()=>{
  const secret='unreviewed-runtime-path'
  const no=projectEvidence({installation:{state:'read',value:{variant:'windows-offline'}}})
  assert.equal(no.native.evergreenPresentBeforeBaseInstall,null)
  const ok=projectEvidence({installation:{state:'read',value:{variant:'windows-offline',phases:[
    {name:'pre-existing-evergreen-before-base-install',detail:{scope:'present-not-provisioned',existingVersion:secret}},
  ]}}})
  assert.equal(ok.native.baseVariant,'windows-offline')
  assert.equal(ok.native.evergreenPresentBeforeBaseInstall,true)
  assert.equal(ok.native.missingRuntimeProvisioning,'not-run')
  assert.equal(ok.native.externalNetworkIsolation,'not-tested')
  assert(!JSON.stringify(ok).includes(secret))
})

test('duplicate or late Evergreen rows cannot certify a pre-install observation',()=>{
  const runtime={name:'pre-existing-evergreen-before-base-install',detail:{scope:'present-not-provisioned'}}
  const begin={name:'verified-installer',detail:{}}
  for(const phases of [[begin,runtime],[runtime,runtime,begin]]) {
    assert.equal(projectEvidence({installation:{state:'read',value:{phases}}})
      .native.evergreenPresentBeforeBaseInstall,null)
  }
})
