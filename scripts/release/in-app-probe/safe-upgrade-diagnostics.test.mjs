import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, realpath, rm, rmdir, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { projectEvidence, summarizeDirectory } from './safe-upgrade-diagnostics.mjs'

const read = value => ({state:'read',value})
const src='f356161af80534cb6ca8f2c18bcbc98d484757d5'
const secret='private-value-do-not-print-123456'
const post = route => ({method:'POST',route,host:secret, at:secret})
test('real historical readiness error can report explicitly zero requests without trusting the catch probe',()=>{
  const result=projectEvidence({
    installation:read({status:'failed',sourceSha:src,forcedCleanup:true,phases:[{name:'in-app-ui-exit',detail:{started:true,exited:true,exitCode:1,timedOut:false,streamsDrained:true}}]}),
    ui:read({status:'failed',diagnosticBeforeFailureProbe:null,lastRequest:post('/session/undefined/execute/sync'),error:'Error: Timed out: owned WebView ready',inputs:[],cases:[]}),
    endpoint:read({status:'closed',stopReason:'requested',requests:[]}),
    supervisor:read({status:'failed',accountDeleted:true,profileDeleted:true,stageRemoved:true,supervisor:{jobEmpty:true,activeBeforeOuterCleanup:0,cleanupErrors:[]},cleanupErrors:[]}),
    child:read({error:'Real in-app update UI failed\n'+secret}),
  })
  assert.equal(result.ui.errorCategory,'owned-webview-ready-timeout')
  assert.equal(result.ui.drivingRoute,'none-observed')
  assert.equal(result.ui.sessionRecorded,false)
  assert.equal(result.ui.process.outcome,'nonzero-exit')
  assert.equal(result.ui.process.timedOut,false)
  assert.equal(result.endpoint.requests.count,0)
  assert.equal(result.endpoint.requests.firstRequestSeen,false)
  assert.equal(result.endpoint.requests.observed,true)
  assert.equal(result.native.lastPhase,'in-app-ui-exit')
  assert.equal(result.native.forcedProductCleanup,true)
  assert.equal(result.ownership.accountDeleted,true)
  assert.equal(result.ownership.activeBeforeOuterCleanup,'none')
  assert.equal(result.scope,'diagnostic-only-not-an-acceptance-result')
  assert.equal(result.ownership.childErrorCategory,'ui-stage-failed')
  assert.ok(!JSON.stringify(result).includes(secret))
})
test('records session creation attempt rather than catch-side malformed session probe',()=>{
  const result=projectEvidence({ui:read({status:'failed',diagnosticBeforeFailureProbe:post('/session'),lastRequest:post('/session/undefined/execute/sync'),
    error:'Error: '+JSON.stringify({value:{error:'session not created',message:secret,stacktrace:secret}})})})
  assert.equal(result.ui.drivingRoute,'session-create')
  assert.equal(result.ui.errorCategory,'driver-session-not-created')
  assert.equal(result.ui.sessionRecorded,false)
  assert.ok(!JSON.stringify(result).includes(secret))
})
test('actions stage never exposes IDs, routes, request times, native window or process identifiers',()=>{
  const result=projectEvidence({
    ui:read({status:'failed',diagnosticBeforeFailureProbe:post('/session/'+secret+'/actions'),lastRequest:post('/session/'+secret+'/execute/sync'),sessionId:secret,error:secret,inputs:[{args:[secret]}],cases:[{name:secret}]}),
    installation:read({status:secret,sourceSha:secret,forcedCleanup:'true',phases:[{name:secret,detail:{pid:secret,image:secret}}]}),
    supervisor:read({status:secret,id:secret,accountSid:secret,cleanupErrors:[secret],supervisor:{jobEmpty:secret,activeBeforeOuterCleanup:7,cleanupErrors:[secret]}}),
    endpoint:read({status:secret,stopReason:secret,url:secret,requests:[{method:'GET',mode:secret,path:secret,status:200,body:secret}]}),
    child:read({error:secret}),
  })
  assert.equal(result.ui.drivingRoute,'actions')
  assert.equal(result.ui.sessionRecorded,true)
  assert.equal(result.native.lastPhase,'unknown')
  assert.equal(result.native.forcedProductCleanup,null)
  assert.equal(result.ownership.activeBeforeOuterCleanup,'remaining')
  assert.equal(result.ownership.outerJobCleanupErrors,1)
  assert.equal(result.endpoint.requests.scenarios.other,1)
  assert.equal(result.endpoint.requests.firstRequestSeen,true)
  assert.equal(result.ownership.childErrorCategory,'other-child-error')
  assert.ok(!JSON.stringify(result).includes(secret))
})
test('historical absence is unknown, not a claim of no driver or no HTTPS request',()=>{
  const result=projectEvidence({ui:read({status:'failed',lastRequest:post('/session/undefined/execute/sync'),error:'Error: Timed out: owned WebView ready'}),endpoint:{state:'absent'}})
  assert.equal(result.ui.drivingRoute,'not-reported')
  assert.equal(result.ui.beforeFailureProbeRecorded,false)
  assert.equal(result.endpoint.requests.observed,false)
  assert.equal(result.endpoint.requests.count,null)
  assert.equal(result.endpoint.requests.firstRequestSeen,null)
})
test('distinguishes outer deadline from inner readiness and does not trust duplicate UI exit',()=>{
  const phase={name:'in-app-ui-exit',detail:{started:true,exited:true,timedOut:true,exitCode:17,forcedNodeTermination:true}}
  const r=projectEvidence({installation:read({phases:[phase]})})
  assert.equal(r.ui.process.outcome,'outer-node-deadline')
  assert.equal(r.ui.errorCategory,'not-reported')
  assert.equal(r.ui.process.forcedNodeTermination,true)
  const d=projectEvidence({installation:read({phases:[phase,phase]})})
  assert.equal(d.ui.process.outcome,'not-reported')
})
test('counts only expected endpoint mode, path, method and status tuples',()=>{
  const rows=[
    ['bad-manifest','/manifest.json',200],['download-error','/candidate.exe',503],
    ['bad-artifact','/candidate.exe',200],['valid','/manifest.json',200],
    ['valid','/candidate.exe',200],['valid','/candidate.exe',502],
  ]
  const requests=rows.map(([mode,path,status])=>({method:'GET',mode,path,status,url:secret,sha256:secret}))
  const r=projectEvidence({endpoint:read({status:'listening',requests})})
  assert.deepEqual(r.endpoint.requests.scenarios,{badManifest:1,download503:1,badArtifact:1,validManifest:1,validArtifact:1,other:1})
  const corrupt=projectEvidence({endpoint:read({requests:Array.from({length:65},()=>requests[0])})})
  assert.equal(corrupt.endpoint.requests.observed,false)
})
test('uses the exact before-catch snapshot key from the pinned historical generator',async()=>{
  const {readFile}=await import('node:fs/promises')
  const generator=await readFile(new URL('./stage_hosted_harness.py',import.meta.url),'utf8')
  assert.ok(generator.includes("record.diagnosticBeforeFailureProbe = pending ? { method: pending.method, route: pending.route } : null"))
})
test('reads only bounded regular JSON, accepts UTF8 BOM, ignores private raw logs',async()=>{
  const root=await realpath(await mkdtemp(path.join(tmpdir(),'milkup-safe-summary-')))
  const ui=path.join(root,'in-app-update-ui.json')
  const ins=path.join(root,'installation.json')
  const ep=path.join(root,'endpoint-report.json')
  const raw=path.join(root,'in-app-ui.stderr.log')
  try{
    await writeFile(ui,'\uFEFF'+JSON.stringify({status:'failed',error:'Error: Timed out: owned WebView ready'}))
    await writeFile(ins,Buffer.from([0xff,0xfe,0]))
    await writeFile(ep,Buffer.alloc(128*1024+1))
    await writeFile(raw,secret)
    const result=await summarizeDirectory(root)
    assert.deepEqual(result.reads,{installation:'invalid-json',ui:'read',endpoint:'size-rejected',supervisor:'absent',child:'absent'})
    assert.ok(!JSON.stringify(result).includes(secret))
    assert.equal(result.ui.errorCategory,'owned-webview-ready-timeout')
  } finally {
    for (const f of [ui,ins,ep,raw]) await rm(f,{force:true})
    await rmdir(root)
  }
})
test('a symbolic link is refused rather than reading an external receipt', {skip:process.platform === 'win32'}, async ()=>{
  const root=await realpath(await mkdtemp(path.join(tmpdir(),'milkup-link-summary-')))
  const owned=path.join(root,'actual.secret')
  const redirect=path.join(root,'in-app-update-ui.json')
  try {
    await writeFile(owned,JSON.stringify({error:secret}))
    await symlink(owned,redirect)
    const report=await summarizeDirectory(root)
    assert.equal(report.reads.ui,'unsafe')
    assert.equal(report.ui.errorCategory,'not-reported')
  } finally {
    for (const f of [redirect,owned]) await rm(f,{force:true})
    await rmdir(root)
  }
})

test('post-exit checkpoint publishes no raw process, hash, version, or filesystem fields',()=>{
  const phases=[
    {name:'in-app-old-normal-exit',detail:{pid:secret,creationTicks:secret}},
    {name:'in-app-restart-candidate-found',detail:{image:secret,path:secret}},
    {name:'in-app-restart-token-verified',detail:{sid:secret}},
    {name:'in-app-restart-hash-observed',detail:{sameAsBoundTarget:false,sameAsOldFixture:true,sha256:secret,productVersion:secret}},
  ]
  const result=projectEvidence({
    installation:read({status:'failed',sourceSha:src,phases}),
    child:read({error:'Restarted image is not exact accepted beta.11 target\n'+secret}),
  })
  assert.deepEqual(result.native.restart,{
    checkpoint:'installed-byte-hash-observed',installedBytesMatchTarget:false,installedBytesMatchRawTarget:null,installedBytesMatchOldFixture:true,
  })
  assert.equal(result.ownership.childErrorCategory,'restarted-image-mismatch')
  assert.equal(result.scope,'diagnostic-only-not-an-acceptance-result')
  assert.ok(!JSON.stringify(result).includes(secret))
})
test('separates ambiguous process, token rejection and native observation errors',()=>{
  for (const [phase,error,checkpoint,category] of [
    ['in-app-restart-discovery-start','Ambiguous restarted application','candidate-discovery-started','automatic-restart-ambiguous'],
    ['in-app-restart-identity-observed','Restarted token mismatch','token-observation-completed','restarted-token-mismatch'],
    ['in-app-restart-candidate-found',secret,'unique-new-candidate-observed','other-child-error'],
  ]) {
    const result=projectEvidence({installation:read({phases:[{name:phase,detail:{token:secret}}]}),child:read({error})})
    assert.equal(result.native.restart.checkpoint,checkpoint)
    assert.equal(result.native.restart.installedBytesMatchTarget,null)
    assert.equal(result.ownership.childErrorCategory,category)
    assert.ok(!JSON.stringify(result).includes(secret))
  }
})
test('successful handover stays distinct from native health or cleanup; duplicate hash phases prove nothing',()=>{
  const hash={name:'in-app-restart-hash-observed',detail:{sameAsBoundTarget:true,sameAsOldFixture:false}}
  const result=projectEvidence({installation:read({status:'failed',phases:[hash,hash,
    {name:'in-app-automatic-restart',detail:{process:secret}},
    {name:'in-app-restart-native-health-start',detail:{image:secret}},
  ]})})
  assert.equal(result.native.restart.checkpoint,'after-restart-native-health-started')
  assert.equal(result.native.restart.installedBytesMatchTarget,null)
  assert.equal(result.native.restart.installedBytesMatchOldFixture,null)
  assert.equal(result.native.status,'failed')
  assert.ok(!JSON.stringify(result).includes(secret))
})

test('separates archive-member, raw Cargo and old bytes with no digest or path output',()=>{
  for (const row of [
    [true,false,false],
    [false,true,false],
    [false,false,true],
    [false,false,false],
    [false,secret,false],
  ]) {
    const result=projectEvidence({installation:read({phases:[{name:'in-app-restart-hash-observed',
      detail:{sameAsBoundTarget:row[0],sameAsRawTarget:row[1],sameAsOldFixture:row[2],sha256:secret,image:secret}}]})})
    assert.equal(result.native.restart.installedBytesMatchTarget,row[0])
    assert.equal(result.native.restart.installedBytesMatchRawTarget,typeof row[1]==='boolean'?row[1]:null)
    assert.equal(result.native.restart.installedBytesMatchOldFixture,row[2])
    assert.ok(!JSON.stringify(result).includes(secret))
  }
})
