// This diagnostic adapter never changes the historical source or the receipt verifier.
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const windows = path.win32
const base = 'f356161af80534cb6ca8f2c18bcbc98d484757d5'
const files = Object.freeze({
  'build-candidate.mjs': '0bca222615954cc519e9e20d2517187e8eab4a35adf58b61f2be83f59a1b6f44',
  'prepare-recovery-kit.mjs': '20308f38b6bc36a539fbc0f9c4256b5f8215e2764718d39b107191c2c53b609a',
  'inspect-recovery-installer.ps1': 'e8296aaea3fb3a82ba05c89883bb1104774b336c93d5b5759ee538f0d441bfee',
})
const workflow = 'Auto-Plugin/milkup/.github/workflows/windows-v2-in-app-upgrade-probe.yml@refs/heads/v2'
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const windowsKey = name => windows.normalize(name).toLowerCase()
const equalPath = (left, right) => typeof left === 'string' && typeof right === 'string' && windowsKey(left) === windowsKey(right)
const signingNames = new Set(['tauri_signing_private_key','tauri_signing_private_key_password','windows_certificate','windows_certificate_password','tauri_config'])

export function legacyEnvironment(inherited, modulePath) {
  assert.ok(windows.isAbsolute(modulePath), 'Expected absolute legacy module directory')
  return {
    ...Object.fromEntries(Object.entries(inherited).filter(([key]) => key.toLowerCase() !== 'psmodulepath')),
    PSModulePath: modulePath,
  }
}

export function legacyInvocation({ image, args, options={}, cwd, script, sample, installer, executable, modulePath, inherited }) {
  // The exact historical Node code calls execFileSync('powershell.exe', ...).
  // No generic launch interception, no custom PowerShell script, no receipt substitution.
  if (typeof image !== 'string' || !/^powershell(?:\.exe)?$/i.test(windows.basename(image))) return null
  assert.match(image, /^powershell\.exe$/i, 'Unexpected legacy PowerShell command')
  assert.ok(Array.isArray(args) && args.length === 6)
  assert.deepEqual(args.slice(0, 3), ['-NoProfile','-NonInteractive','-File'])
  assert.equal(args[4], '-InstallerPath')
  assert.ok(equalPath(args[3], script), 'Unexpected legacy inspector script')
  assert.ok(windows.isAbsolute(args[5]) && (equalPath(args[5], sample) || equalPath(args[5], installer)), 'Unexpected PE input')
  assert.ok(equalPath(options.cwd ?? cwd, cwd), 'Unexpected inspector working directory')
  assert.ok(!options.shell, 'Legacy inspector must not be shell-mediated')
  return [executable, args, { ...options, cwd, env: legacyEnvironment(options.env ?? inherited, modulePath) }]
}

const phasePlan = Object.freeze({
  stock:Object.freeze({ checkout:'stock', variant:'windows-standard', version:'2.0.0-beta.10', limit:32*1024*1024 }),
  'stock-offline':Object.freeze({ checkout:'stock', variant:'windows-offline', version:'2.0.0-beta.10', limit:512*1024*1024 }),
  target:Object.freeze({ checkout:'target', variant:'windows-standard', version:'2.0.0-beta.11', limit:32*1024*1024 }),
})
export function packagingPhase(phase, sha) {
  assert.ok(Object.hasOwn(phasePlan, phase), 'Unexpected packaging lane')
  assert.match(sha, /^[0-9a-f]{40}$/)
  const plan=phasePlan[phase]
  assert.equal(sha===base, plan.checkout==='stock', 'Incorrect product SHA for packaging phase')
  return plan
}

export async function digestBoundedInstaller(file, max) {
  const info=lstatSync(file)
  assert.ok(info.isFile() && !info.isSymbolicLink() && equalPath(realpathSync(file),file) && info.size>0 && info.size<=max,
    'Expected bounded plain candidate receipt bytes')
  let bytes=0
  const hash=createHash('sha256')
  for await (const chunk of createReadStream(file)) {
    bytes+=chunk.length
    assert.ok(bytes<=info.size, 'Candidate grew during read')
    hash.update(chunk)
  }
  assert.equal(bytes,info.size)
  return {bytes,sha256:hash.digest('hex')}
}

export function requireHostedBuild(env, platform, phase, sha) {
  assert.equal(platform, 'win32')
  assert.equal(env.GITHUB_ACTIONS, 'true')
  assert.equal(env.RUNNER_ENVIRONMENT, 'github-hosted')
  assert.equal(env.RUNNER_OS, 'Windows')
  assert.equal(env.GITHUB_REPOSITORY, 'Auto-Plugin/milkup')
  assert.equal(env.GITHUB_REF, 'refs/heads/v2')
  assert.equal(env.GITHUB_EVENT_NAME, 'push')
  assert.equal(env.GITHUB_RUN_ATTEMPT, '1')
  assert.equal(env.GITHUB_WORKFLOW_REF, workflow)
  assert.ok(env.GITHUB_SHA && /^[0-9a-f]{40}$/.test(env.GITHUB_SHA))
  assert.ok(env.GITHUB_RUN_ID && /^[1-9][0-9]{0,19}$/.test(env.GITHUB_RUN_ID))
  assert.ok(!Object.keys(env).some(key => signingNames.has(key.toLowerCase()) && env[key]), 'No signing or configuration override allowed')
  assert.ok(windows.isAbsolute(env.GITHUB_WORKSPACE ?? '') && windows.isAbsolute(env.RUNNER_TEMP ?? ''))
  return packagingPhase(phase,sha)
}

function boundedRegular(file, max) {
  const info = lstatSync(file)
  assert.ok(info.isFile() && !info.isSymbolicLink() && info.size > 0 && info.size <= max)
  const bytes = readFileSync(file)
  assert.equal(bytes.length, info.size)
  return bytes
}

async function main() {
  assert.equal(process.platform, 'win32', 'Windows legacy reader only')
  const [mode, expectedVersion, phase, sha, ...extra] = process.argv.slice(2)
  assert.deepEqual(extra, [])
  assert.ok(['preflight','build'].includes(mode))
  assert.match(expectedVersion, /^\d+\.\d+\.\d+\.\d+(?: .*\S)?$/)
  const cwd = realpathSync(process.cwd())
  const releaseDir = path.join(cwd, 'scripts', 'release')
  const script = path.join(releaseDir, 'inspect-recovery-installer.ps1')
  for (const [leaf, hash] of Object.entries(files)) {
    assert.equal(digest(boundedRegular(path.join(releaseDir, leaf), 256*1024)), hash, 'Historical packaging source changed: '+leaf)
  }
  assert.ok(path.isAbsolute(process.env.SystemRoot ?? ''))
  const system32 = realpathSync(path.join(process.env.SystemRoot,'System32'))
  const sample = path.join(system32, 'kernel32.dll')
  const tools = path.join(system32, 'WindowsPowerShell', 'v1.0')
  const executable = path.join(tools, 'powershell.exe')
  const modulePath = path.join(tools,'Modules')
  assert.ok(lstatSync(executable).isFile() && lstatSync(path.join(modulePath,'Microsoft.PowerShell.Utility','Microsoft.PowerShell.Utility.psd1')).isFile(), 'Legacy signing/hash utility module missing')
  let installer = null, output = null, plan = null
  if (mode === 'build') {
    plan=requireHostedBuild(process.env, process.platform, phase, sha)
    assert.ok(equalPath(cwd, realpathSync(path.join(process.env.GITHUB_WORKSPACE, plan.checkout))), 'Expected exact hosted phase checkout CWD')
    const git = (...gitArgs) => childProcess.execFileSync('git', gitArgs, {encoding:'utf8', cwd}).trim()
    assert.equal(git('rev-parse','HEAD'), sha)
    if (phase === 'target') assert.equal(git('show','-s','--format=%P','HEAD'), base)
    assert.equal(git('status','--porcelain'), '')
    output = path.join(realpathSync(process.env.RUNNER_TEMP), 'up-'+phase+'-build')
    assert.equal(JSON.parse(boundedRegular(path.join(cwd,'package.json'),65536)).version, plan.version)
    installer = path.join(output,'deliverable','milkup-'+plan.version+'-'+plan.variant+'-'+sha.slice(0,12)+'.exe')
  } else {
    assert.equal(phase, undefined)
    assert.equal(sha, undefined)
  }
  const calls = []
  const original = childProcess.execFileSync
  childProcess.execFileSync = function(image, args, options) {
    // Resolve the actual spawn at the last possible boundary, including when a
    // caller replaces options.env or the packaging process changes process.env.
    const use = legacyInvocation({image,args,options,cwd,script,sample,installer,executable,modulePath,inherited:process.env})
    if (!use) return Reflect.apply(original, this, arguments)
    const result = Reflect.apply(original, this, use)
    calls.push(equalPath(args[5],sample) ? 'preflight' : 'installer')
    return result
  }
  syncBuiltinESMExports()
  try {
    const { inspectWindowsInstaller } = await import(pathToFileURL(path.join(releaseDir,'prepare-recovery-kit.mjs')).href)
    const actual = inspectWindowsInstaller(sample)
    const bytes = boundedRegular(sample,16*1024*1024)
    assert.equal(bytes.readUInt16LE(0), 0x5a4d)
    const offset = bytes.readUInt32LE(0x3c)
    assert.ok(offset >= 64 && offset+4 <= bytes.length)
    assert.equal(bytes.readUInt32LE(offset), 0x00004550)
    assert.equal(actual.productVersion, expectedVersion)
    assert.equal(actual.sha256, digest(bytes))
    assert.deepEqual(calls,['preflight'])
    console.log(JSON.stringify({ status:'legacy-preflight-passed-through-exact-node-spawn', productVersion:actual.productVersion, sha256:actual.sha256, phase:phase ?? 'preflight-only'}))
    if (mode === 'build') {
      const { buildCandidate } = await import(pathToFileURL(path.join(releaseDir,'build-candidate.mjs')).href)
      const receipt = await buildCandidate(plan.variant,output,sha)
      assert.deepEqual(calls, ['preflight','installer'], 'Actual post-build legacy spawn was not observed')
      const witness=await digestBoundedInstaller(installer,plan.limit)
      assert.equal(receipt.installer.sha256,witness.sha256)
      assert.equal(receipt.installer.bytes,witness.bytes)
      assert.equal(receipt.variant,plan.variant)
    }
  } finally {
    childProcess.execFileSync = original
    syncBuiltinESMExports()
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main()
