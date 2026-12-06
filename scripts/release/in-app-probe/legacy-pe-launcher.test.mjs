import { test } from 'node:test'
import assert from 'node:assert/strict'
import { legacyEnvironment, legacyInvocation, requireHostedBuild } from './legacy-pe-launcher.mjs'

const modules='C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules'
const executable='C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
const cwd='D:\\a\\milkup\\stock'
const script=cwd+'\\scripts\\release\\inspect-recovery-installer.ps1'
const sample='C:\\Windows\\System32\\kernel32.dll'
const installer='D:\\temp\\up-stock-build\\deliverable\\milkup-2.0.0-beta.10-windows-standard-f356161af805.exe'
const inherited={PsMoDuLePaTh:'bad parent', PATH:'untouched', SystemRoot:'C:\\Windows'}
const entry=(file=sample)=>({image:'powershell.exe',args:['-NoProfile','-NonInteractive','-File',script,'-InstallerPath',file],cwd,script,sample,installer,modulePath:modules,executable,inherited})
test('drops all case-insensitive PSModulePath aliases without mutating parent env',()=>{
  const before={...inherited,PSMODULEPATH:'uppercase',psmodulepath:'lowercase'}
  assert.deepEqual(legacyEnvironment(before,modules), {PATH:'untouched',SystemRoot:'C:\\Windows',PSModulePath:modules})
  assert.equal(Object.keys(before).length,5)
})
test('matches the untouched sample and package with the same actual executable, cwd and env',()=>{
  const [first,args1,opts1]=legacyInvocation(entry())
  const [second,args2,opts2]=legacyInvocation(entry(installer))
  assert.equal(first,executable)
  assert.equal(second,first)
  assert.equal(args1[5],sample)
  assert.equal(args2[5],installer)
  assert.deepEqual(opts1,opts2)
  assert.equal(opts2.cwd,cwd)
})
test('normalizes only the actual spawn even when packaging replaces its child environment after preflight',()=>{
  const boot=entry()
  assert.equal(legacyInvocation(boot)[2].env.PSModulePath,modules)
  const later=entry(installer)
  later.options={cwd,encoding:'utf8',env:{psmodulepath:'stale',PsModulePath:'stale again',TEMP:'bound temp'}}
  assert.deepEqual(legacyInvocation(later)[2],{cwd,encoding:'utf8',env:{TEMP:'bound temp',PSModulePath:modules}})
})
test('non-legacy children, including pnpm and PowerShell 7, stay untouched',()=>{
  for (const image of ['pwsh.exe','node.exe','gh.exe','pnpm.cmd','git']) assert.equal(legacyInvocation({...entry(),image}), null)
})
for(const [name,change] of Object.entries({
  'outside script': x=>x.args[3]='D:\\other\\inspect-recovery-installer.ps1',
  'other PE': x=>x.args[5]='D:\\other.exe',
  'relative PE': x=>x.args[5]='sample.dll',
  'legacy from an untrusted PATH': x=>x.image='D:\\other\\powershell.exe',
  'unexpected shell mode': x=>x.options={shell:true},
  'different cwd': x=>x.options={cwd:'D:\\other'},
  'trailing command': x=>x.args.push('other'),
  'unsafe extra flag': x=>x.args[2]='-Command',
})) test('refuses '+name,()=>{const x=entry();change(x);assert.throws(()=>legacyInvocation(x))})
const stock='f356161af80534cb6ca8f2c18bcbc98d484757d5'
const good={GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted',RUNNER_OS:'Windows',GITHUB_REPOSITORY:'Auto-Plugin/milkup',GITHUB_REF:'refs/heads/v2',GITHUB_EVENT_NAME:'push',GITHUB_RUN_ATTEMPT:'1',GITHUB_WORKFLOW_REF:'Auto-Plugin/milkup/.github/workflows/windows-v2-in-app-upgrade-probe.yml@refs/heads/v2',GITHUB_SHA:'a'.repeat(40),GITHUB_RUN_ID:'1234',GITHUB_WORKSPACE:'D:\\a\\milkup',RUNNER_TEMP:'D:\\temp'}
test('packaging guard covers exact hosted context and both separate test phases',()=>{
  requireHostedBuild(good,'win32','stock',stock)
  requireHostedBuild(good,'win32','target','b'.repeat(40))
})
for (const [name,context] of Object.entries({
  'desktop':{},'wrong repo':{...good,GITHUB_REPOSITORY:'elsewhere/milkup'},
  'wrong ref':{...good,GITHUB_REF:'refs/heads/main'},'not hosted':{...good,RUNNER_ENVIRONMENT:'self-hosted'},
  'wrong workflow':{...good,GITHUB_WORKFLOW_REF:'unexpected'},'retry':{...good,GITHUB_RUN_ATTEMPT:'2'},
  'private signing material':{...good,Tauri_Signing_Private_Key:'synthetic fixture'},
  'Windows signing material':{...good,windows_certificate:'synthetic fixture'},
  'product override':{...good,TAURI_CONFIG:'synthetic fixture'},
})) test('build guard refuses '+name,()=>assert.throws(()=>requireHostedBuild(context,'win32','stock',stock)))
test('build guard refuses old source SHA as target, foreign source as stock and client packaging',()=>{
  for (const [phase, sha] of [['target',stock],['stock','b'.repeat(40)],['client',stock]]) assert.throws(()=>requireHostedBuild(good,'win32',phase,sha))
})
