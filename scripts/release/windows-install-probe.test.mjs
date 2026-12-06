import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { admit, failedRequest, failedRun, marker, requestPath, setupPaths, source, summarize, validateLegacyProof } from './windows-install-probe.mjs'

function fixture() {
  const head='a'.repeat(40), before='b'.repeat(40), repository='Auto-Plugin/milkup', ref='refs/heads/v2'
  return {head, parents:[before], grandparents:[failedRequest], requestDelta:['A\t'+requestPath], setupDelta:setupPaths.map(p=>'M\t'+p), event:{ref,created:false,deleted:false,forced:false,before,after:head,head_commit:{id:head,message:marker},repository:{full_name:repository}},env:{GITHUB_WORKFLOW_REF:repository+'/.github/workflows/windows-v2-install-probe.yml@'+ref,GITHUB_REPOSITORY:repository,GITHUB_REF:ref,GITHUB_EVENT_NAME:'push',GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted',RUNNER_OS:'Windows',GITHUB_RUN_ATTEMPT:'1',GITHUB_SHA:head},request:{schema:2,mode:'hosted-runner-account-install-smoke-with-legacy-powershell-preflight',supersedesRun:failedRun,sourceSha:source,expectedParent:before,variants:['windows-standard','windows-offline'],uploadPackages:false,publish:false}}
}
test('admits only the request added immediately after the reviewed setup after the pinned failed request',()=>admit(fixture()))
for (const [label,mutate] of Object.entries({
  fork:x=>x.event.repository.full_name='elsewhere/milkup', main:x=>x.env.GITHUB_REF='refs/heads/main', forced:x=>x.event.forced=true, stale:x=>x.parents=['0'.repeat(40)], merge:x=>x.parents.push(source), replay:x=>x.env.GITHUB_RUN_ATTEMPT='2', differentWorkflow:x=>x.env.GITHUB_WORKFLOW_REF+='-', selfHosted:x=>x.env.RUNNER_ENVIRONMENT='self-hosted', wrongFailedRequest:x=>x.grandparents=[source], wrongSource:x=>x.request.sourceSha=x.head, wrongFailedRun:x=>x.request.supersedesRun=1, oldMarker:x=>x.event.head_commit.message='[windows-v2-install-smoke-once]', oldRequest:x=>x.requestDelta=['A\trelease/windows-install-probe-request.json'], addedSetupFile:x=>x.setupDelta[0]=x.setupDelta[0].replace(/^M/, 'A'), foreignCodeInSetup:x=>x.setupDelta.push('M\tapps/desktop/src/main.ts'), extraChange:x=>x.requestDelta.push('A\tother'), modifiedRequest:x=>x.requestDelta=['M\t'+requestPath], alteredRequest:x=>x.request.variants.pop(), upload:x=>x.request.uploadPackages=true, publish:x=>x.request.publish=true, nestedMarker:x=>x.event.head_commit.message='other '+marker,
})) test('rejects '+label,()=>{const x=fixture();mutate(x);assert.throws(()=>admit(x))})

const digest='1'.repeat(64)
function legacyProof() {
  return { env: {}, receipt: { productVersion: '10.0.26100.8032', sha256: digest }, nodeSha256: digest, expectedVersion: '10.0.26100.8032' }
}
test('legacy preflight must agree on a system PE independently', () => validateLegacyProof(legacyProof()))
for (const [label, mutate] of Object.entries({
  inherited:x=>x.env.PSModulePath='bad', lowerCase:x=>x.env.psmodulepath='', wrongHash:x=>x.receipt.sha256='2'.repeat(64), wrongVersion:x=>x.receipt.productVersion='10.0.0.0', blankVersion:x=>x.expectedVersion='',
})) test('rejects legacy proof: '+label,()=>{const x=legacyProof();mutate(x);assert.throws(()=>validateLegacyProof(x))})

function receipts(variant) {
 const candidate={signed:false,releasePublished:false,status:'built-not-installed',sourceSha:source,variant,installer:{sha256:digest,bytes:123}}
 const record={status:'passed',sourceSha:source,variant,receipt:structuredClone(candidate),guiAcceptance:'window-smoke-only',missingRuntime:'not-run',offlineRuntimeProvisioning:'not-run',upgrade:'not-run',forcedCleanup:false,installedBinary:{sha256:'2'.repeat(64)},phases:[{name:'verified-installer'},{name:'native-window-observed'},{name:'normal-close',detail:{exitCode:0}},{name:'uninstall-and-document-preservation',detail:{applicationRemoved:true}}]}
 return [record,candidate,source,variant,digest]
}
for (const variant of ['windows-standard','windows-offline']) test('credits bounded installed smoke only: '+variant,()=>assert.equal(summarize(...receipts(variant)).missingRuntime,'not-run'))
for (const [label,mutate] of Object.entries({
 swapped:r=>r[0].receipt.installer.sha256='0'.repeat(64),force:r=>r[0].forcedCleanup=true,omitted:r=>r[0].phases.splice(2,1),outOfOrder:r=>r[0].phases.reverse(),abnormal:r=>r[0].phases[2].detail.exitCode=3,notRemoved:r=>r[0].phases[3].detail.applicationRemoved=false,claimedOffline:r=>r[0].offlineRuntimeProvisioning='passed',wrongVariant:r=>r[0].variant='windows-offline',
})) test('rejects incomplete receipts: '+label,()=>{const r=receipts('windows-standard');mutate(r);assert.throws(()=>summarize(...r))})

test('no workflow dispatch, cross-run payload, signing, hosting or artifact upload; old guard not spoofed',()=>{
 const y=readFileSync(new URL('../../.github/workflows/windows-v2-install-probe.yml',import.meta.url),'utf8')
 for(const k of ['branches: [v2]',requestPath,'contents: read','max-parallel: 1','runs-on: windows-2025','persist-credentials: false','build-candidate.mjs','verify-candidate.mjs','./scripts/release/install-candidate.ps1','[windows-standard, windows-offline]'])assert.ok(y.includes(k),k)
 assert.doesNotMatch(y,/workflow_dispatch|upload-artifact|download-artifact|actions: write|contents: write|run-repair-health-standard|GITHUB_REF\s*[:=]|TAURI_SIGNING_PRIVATE_KEY\s*:/)
 assert.ok(y.includes('ref: '+source))
 assert.ok(y.includes(marker))
 assert.doesNotMatch(y,/windows-install-probe-request\.json|\[windows-v2-install-smoke-once\]/)
 assert.ok(y.indexOf('legacy-preflight') < y.indexOf('rustup toolchain install'))
 assert.equal(y.match(/Remove-Item Env:PSModulePath/g)?.length, 2)
 assert.match(y, /Remove-Item Env:PSModulePath[^\n]*\n +\$proof=& node[^\n]+legacy-preflight/)
 assert.match(y, /Remove-Item Env:PSModulePath[^\n]*\n +node scripts\/release\/build-candidate\.mjs/)
 assert.doesNotMatch(y, /SetEnvironmentVariable|Set-ExecutionPolicy/)

})
