"""Produce an unexecuted hosted-only Windows harness from reviewed frozen history."""
import argparse, json, hashlib, tomllib
from pathlib import Path
from prepare_fixture_overlays import BASE, HISTORICAL, read, instance

# Python reads package and process provenance only; all execution is later, on
# the real admitted hosted workflow. No normal user profile can invoke the scripts.
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('repo',type=Path)
parser.add_argument('output',type=Path)
args=parser.parse_args()
repo=args.repo.resolve(strict=True)
scratch=Path(__file__).resolve().parent
destination=args.output.resolve()
if destination.exists() or destination.is_relative_to(repo): raise ValueError('New output outside source required')
root='scripts/release/'
# Keep the small native exercise on the same registry bytes as exact product
# Cargo.lock, even when local caches or the registry contain newer versions.
native_lock=tomllib.loads((scratch/'native-tls-preflight/Cargo.lock').read_text(encoding='utf-8'))
product_lock=tomllib.loads(read(repo,BASE,'apps/desktop/src-tauri/Cargo.lock').decode('utf-8'))
def registry_key(package):
    return tuple(package.get(field) for field in ('name','version','source','checksum'))
known={registry_key(package) for package in product_lock['package'] if package.get('source')}
local=[package['name'] for package in native_lock['package'] if not package.get('source')]
if local!=['milkup-upgrade-tls-native-probe'] or any(
    registry_key(package) not in known for package in native_lock['package'] if package.get('source')
):
    raise ValueError('TLS exercise lock does not derive from exact product dependencies')
oldtarget='5fd33f2b63de2755268af6d669b0f4b3b1f21b96'
oldclient='6eb10ba8aa21c42ed6291f8ebfc2cfdc68bbe784'
targdigest='e4deb93fc3500cb3b49c7da94c6e777e47ea09851e0f9e6dd3b94aba31cc9f75'
imagedigest='b129fd49f988eb700db8e606990c7c1f00be92b3fab0d99b4f1bf7070a6c82f6'
basedigest='c9c5b8bf8e8c75607d3288fc105553dce9cd22bf625fa84d86b45cbd32c7a648'
dot_guard=". (Join-Path $PSScriptRoot 'isolated-upgrade-binding.ps1')\nAssert-IsolatedUpdaterRunner"
files={root+p:read(repo,HISTORICAL,root+p) for p in '''
run-repair-health-standard.ps1
install-candidate.ps1
WindowsInstallWindow.cs
repair-health.mjs
startup-comparison.ps1
InstalledStartupProcess.cs
startup-comparison-observe.mjs
startup-comparison-contract.mjs
startup-comparison-verify.mjs
installed-document-health.mjs
installed-dialog-input.ps1
InstalledDialogInput.cs
in-app-update-native.ps1
in-app-update-ui.mjs
test-support/in-app-update-server.mjs
test-support/signing-fixture.mjs
cross-version-state.ps1
cross-version-path.ps1
in-app-update-contract.mjs
in-app-update-contract.test.mjs
in-app-update-server.test.mjs
owned-exit-witness.test.ps1
'''.split()}
for p in ('scripts/ci/WindowsMermaidStandardUser.cs','tests/windows/mermaid-product-e2e.mjs','tests/windows/mermaid-frontend-contract.mjs'):
    files[p]=read(repo,HISTORICAL,p)
for p in ('verify-candidate.mjs','update-readiness.mjs'):
    files[root+p]=read(repo,BASE,root+p)
files[root+'isolated-upgrade-binding.ps1']=(scratch/'isolated-upgrade-binding.ps1').read_bytes()

def alter(filename, changes):
    p=root+filename
    for a,b in changes:
        files[p]=instance(files[p],a,b)

alter('run-repair-health-standard.ps1',[
("if ($env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_OS -cne 'Windows' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:GITHUB_REPOSITORY -cne 'Auto-Plugin/milkup' -or $env:GITHUB_REF -cnotin @('refs/heads/dot/release-quality-integration-20261112','refs/heads/dot/gap-native-capabilities-20261114')) { throw 'Exact ephemeral candidate runner required' }",dot_guard),
(" if ($env:GITHUB_REF -ceq 'refs/heads/dot/gap-native-capabilities-20261114' -and !($spec.nativeIme -or $spec.signedRecovery -or $spec.inAppUpdate)) { throw 'Native input branch requires its explicit scoped mode' }",
f" if (!$spec.inAppUpdate -or $spec.nativeIme -or $spec.signedRecovery -or $spec.crossVersion -or $spec.documentHealth -or $spec.startupComparison -or $spec.variant -cne 'windows-standard' -or $spec.sourceSha -cne '{BASE}') {{ throw 'Only the precise in-app child is admitted here' }}"),
("if ($env:GITHUB_REF -ceq 'refs/heads/dot/gap-native-capabilities-20261114' -and !($NativeIme -or $SignedRecovery -or $InAppUpdateDirectory)) { throw 'Native input branch requires its explicit scoped mode' }",
f"""if (!$InAppUpdateDirectory -or !$InAppUpdateFixtureDirectory -or $Variant -cne 'windows-standard' -or $SourceSha -cne '{BASE}') {{throw 'Only exact-base standard in-app upgrade admitted'}}
Plain (Join-Path $InAppUpdateFixtureDirectory 'same-run-binding.json')
$binding=Read-IsolatedUpdaterBinding (Join-Path $InAppUpdateFixtureDirectory 'same-run-binding.json')"""),
("'scripts/release/test-support/in-app-update-server.mjs','scripts/release/test-support/signing-fixture.mjs'",
 "'scripts/release/test-support/in-app-update-server.mjs','scripts/release/test-support/windows-loopback-certificate.mjs','scripts/release/test-support/signing-fixture.mjs'"),
("'scripts/release/in-app-update-native.ps1','scripts/release/in-app-update-ui.mjs'", "'scripts/release/isolated-upgrade-binding.ps1','scripts/release/in-app-update-native.ps1','scripts/release/in-app-update-ui.mjs'"),
(" $inputRoot=Join-Path $stage 'input';NewDir $inputRoot",
" if ($receipt.installer.sha256 -cne $binding.baseInstallerSha256) {throw 'Old stock installer does not match same-run binding'}\n $inputRoot=Join-Path $stage 'input';NewDir $inputRoot"),
(f" $InAppUpdateDirectory '{oldtarget}' $Variant"," $InAppUpdateDirectory $binding.targetSha $Variant"),
(f"  if ($updateReceipt.installer.sha256 -cne '{targdigest}') {{throw 'Exact existing target bytes required'}}",
"  if ($updateReceipt.installer.sha256 -cne $binding.targetInstallerSha256 -or $updateReceipt.version -cne '2.0.0-beta.11') {throw 'Exact same-run target bytes required'}"),
("@('fixture-manifest.json','milkup-desktop.exe')","@('fixture-manifest.json','same-run-binding.json','milkup-desktop.exe')"),
(f"$f.sourceSha -cne '{oldclient}' -or $f.feature", "$f.sourceSha -cne $binding.clientSha -or $f.sha256 -cne $binding.clientBinarySha256 -or $f.feature"),
(',"GITHUB_REF=$env:GITHUB_REF","GITHUB_SHA=$env:GITHUB_SHA")',
 ',"GITHUB_REF=$env:GITHUB_REF","GITHUB_SHA=$env:GITHUB_SHA","GITHUB_EVENT_NAME=$env:GITHUB_EVENT_NAME","GITHUB_WORKFLOW_REF=$env:GITHUB_WORKFLOW_REF","GITHUB_RUN_ATTEMPT=$env:GITHUB_RUN_ATTEMPT","GITHUB_RUN_ID=$env:GITHUB_RUN_ID","MILKUP_WINDOWS_UPGRADE_BINDING_SHA256=$env:MILKUP_WINDOWS_UPGRADE_BINDING_SHA256")'),
("if (!$jobEmpty -or !$audit.supervisor.success", "if (!$jobEmpty -or !$audit.supervisor.success"), # Keep native supervisor strict.
("try {Plain $stage;Remove-Item -LiteralPath $stage -Recurse -Force;",
 "try {Plain $stage; $expected=[IO.Path]::GetFullPath((Join-Path $repo ('.tmp/repair-health-'+$id))); if ((Resolve-Path -LiteralPath $stage).Path -cne $expected) {throw 'Owned stage absolute path mismatch'};Remove-Item -LiteralPath $stage -Recurse -Force;")
])
alter('install-candidate.ps1',[
("if ($env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_OS -cne 'Windows') { throw 'Requires ephemeral Windows Actions runner' }",dot_guard+f"""
if (!$InAppUpdateDirectory -or !$InAppUpdateFixtureDirectory -or $Variant -cne 'windows-standard' -or $SourceSha -cne '{BASE}' -or $RepairSameVersion -or $NativeIme -or $SignedRecovery -or $CrossVersionDirectory -or $StartupComparison -or $DocumentHealth) {{throw 'Only the exact in-app installer is admitted here'}}"""),
("$record['receipt']=$receipt","$record['receipt']=$receipt\n  $binding=Read-IsolatedUpdaterBinding (Join-Path $InAppUpdateFixtureDirectory 'same-run-binding.json')\n  if ($receipt.installer.sha256 -cne $binding.baseInstallerSha256) {throw 'Exact original installer identity required'}"),
])
alter('cross-version-state.ps1',[
("if ($env:GITHUB_ACTIONS -cne 'true' -or $env:GITHUB_REF -cne 'refs/heads/dot/gap-native-capabilities-20261114') { throw 'Exact isolated native acceptance required' }",dot_guard),
])
alter('in-app-update-native.ps1',[
(" $fixture=Get-Content", " $binding=Read-IsolatedUpdaterBinding (Join-Path $InAppUpdateFixtureDirectory 'same-run-binding.json')\n $fixture=Get-Content"),
(f"$fixture.sourceSha -cne '{oldclient}'", "$fixture.sourceSha -cne $binding.clientSha -or $fixture.sha256 -cne $binding.clientBinarySha256"),
(f"'verify-candidate.mjs'),$InAppUpdateDirectory,'{oldtarget}'", "'verify-candidate.mjs'),$InAppUpdateDirectory,$binding.targetSha"),
(f"$target.installer.sha256 -cne '{targdigest}'", "$target.installer.sha256 -cne $binding.targetInstallerSha256"),
("$EvidenceDirectory,$target.installer.path,$pwsh)","$EvidenceDirectory,$target.installer.path,$pwsh,$binding.targetInstallerSha256)"),
("  try { $null=Invoke-RestMethod -Uri", "  Phase 'in-app-restart-detach-start' @{}\n  try { $null=Invoke-RestMethod -Uri"),
("  $restart=$null;$until=[DateTime]::UtcNow.AddSeconds(120)", "  Phase 'in-app-restart-discovery-start' @{}\n  $restart=$null;$until=[DateTime]::UtcNow.AddSeconds(120)"),
("  $restartIdentity=[WindowsMermaidStandardUser]::ObserveProcesses", "  Phase 'in-app-restart-candidate-found' @{}\n  $restartIdentity=[WindowsMermaidStandardUser]::ObserveProcesses"),
("  if ($restartIdentity.token.sid -cne", "  Phase 'in-app-restart-identity-observed' @{}\n  if ($restartIdentity.token.sid -cne"),
("  $newHash=(Get-FileHash -LiteralPath $binary", "  Phase 'in-app-restart-token-verified' @{}\n  $newHash=(Get-FileHash -LiteralPath $binary"),
("  if ($newHash -cne '"+imagedigest+"')", "  Phase 'in-app-restart-hash-observed' @{sameAsBoundTarget=$newHash -ceq $binding.targetBinarySha256;sameAsRawTarget=$newHash -ceq $binding.targetRawBinarySha256;sameAsOldFixture=$newHash -ceq $binding.clientBinarySha256}\n"+"  if ($newHash -cne '"+imagedigest+"')"),
("  & (Join-Path $PSScriptRoot 'cross-version-state.ps1') -InstallDirectory $install -Binary $binary -Version '2.0.0-beta.11' -Document $document -EvidenceDirectory $EvidenceDirectory -Label 'after-upgrade'", "  Phase 'in-app-restart-state-inspection' @{}\n  & (Join-Path $PSScriptRoot 'cross-version-state.ps1') -InstallDirectory $install -Binary $binary -Version '2.0.0-beta.11' -Document $document -EvidenceDirectory $EvidenceDirectory -Label 'after-upgrade'"),
("  VerifyOwnedStartupAndClose 'in-app-restarted-' 'inAppRestartWindows' 'upgrade' $restart", "  Phase 'in-app-restart-native-health-start' @{}\n  VerifyOwnedStartupAndClose 'in-app-restarted-' 'inAppRestartWindows' 'upgrade' $restart"),
(f"$newHash -cne '{imagedigest}'", "$newHash -cne $binding.targetBinarySha256"),
])
# The old exact certificate generator is a transport regression input only.
# Strip its CLI: it may be imported by the inert preflight, never run as endpoint.
ep=root+'test-support/in-app-update-server.mjs'
legacy_endpoint=files[ep]
cli=b"if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {"
if legacy_endpoint.count(cli)!=1:
    raise ValueError('Historical fixture CLI shape changed')
files[root+'test-support/in-app-update-server-ca-as-leaf.mjs']=legacy_endpoint.split(cli,1)[0]
files[root+'test-support/windows-loopback-certificate.mjs']=(scratch/'windows-loopback-certificate.mjs').read_bytes()
def trim_exact(data,start,end,replacement):
    if data.count(start)!=1 or data.count(end)!=1:
        raise ValueError('Historical certificate block shape changed')
    first,last=data.index(start),data.index(end)
    if first>=last:
        raise ValueError('Historical certificate block order changed')
    return data[:first]+replacement+data[last:]
files[ep]=trim_exact(files[ep],b"  // Signing key stays in this process.",b"  const signed = signedFixture",
b"""  // Windows uses an in-memory CA and a distinct IP SAN TLS server leaf.
  // The legacy offline Unix path is only used by the Node unit tests.
  const windowsChain = dotnetCertificate ? makeWindowsLoopbackCertificate(openssl) : null
  const key = windowsChain?.key ??
    generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' })
  const certificateArgs = [
    'req', '-new', '-x509', '-key', '/dev/stdin', '-outform', 'PEM', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-addext', 'basicConstraints=critical,CA:TRUE',
  ]
  const cert = windowsChain?.cert ?? execFileSync(
    '/bin/sh',
    ['-c', 'cat | "$@"', 'certificate', openssl, ...certificateArgs],
    {input:key, timeout:15000, maxBuffer:16384, stdio:['pipe','pipe','pipe'], windowsHide:true},
  )
""")
alter('test-support/in-app-update-server.mjs',[
("import { signedFixture } from './signing-fixture.mjs'",
 "import { signedFixture } from './signing-fixture.mjs'\nimport { makeWindowsLoopbackCertificate } from './windows-loopback-certificate.mjs'"),
("  const server = createServer({ key, cert }, async (req, res) => {",
 "  const server = createServer({ key, cert: windowsChain?.serverLeaf ?? cert }, async (req, res) => {"),
])

alter('test-support/in-app-update-server.mjs',[
("  const [directory, installer, openssl] = process.argv.slice(2)",
 "  const [directory, installer, openssl, expectedTargetSha256, ...rest] = process.argv.slice(2)\n  assert.deepEqual(rest, [])\n  assert.match(expectedTargetSha256, /^[0-9a-f]{64}$/)"),
("  assert.equal(process.env.GITHUB_ACTIONS, 'true')",
 """  assert.equal(process.env.GITHUB_ACTIONS, 'true')
  assert.equal(process.env.GITHUB_REF, 'refs/heads/v2')
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
  assert.equal(process.env.GITHUB_REPOSITORY, 'Auto-Plugin/milkup')
  assert.equal(process.env.GITHUB_RUN_ATTEMPT, '1')
  assert.equal(process.env.GITHUB_WORKFLOW_REF, 'Auto-Plugin/milkup/.github/workflows/windows-v2-in-app-upgrade-probe.yml@refs/heads/v2')
  assert((await stat(installer)).size < 32 * 1024 * 1024)"""),
(f"  assert.equal(hash(artifact), '{targdigest}')","  assert.equal(hash(artifact), expectedTargetSha256)"),
])

# Preserve the last driving request before the existing catch-side state probe overwrites it.
# This adds evidence only: no changed wait, input, restart, failure or cleanup behavior.
alter('in-app-update-ui.mjs',[
    ("  record.error = String(error)\n  try {\n    record.finalState = await updateState()",
     "  record.error = String(error)\n  const pending = record.lastRequest\n"
     "  record.diagnosticBeforeFailureProbe = pending ? { method: pending.method, route: pending.route } : null\n"
     "  try {\n    record.finalState = await updateState()"),
])
alter('in-app-update-contract.mjs',[
(f"export const targetHash = '{targdigest}'\nconst imageHash = '{imagedigest}'",
 f"""const baseSha = '{BASE}'
export function validateBinding(b) {{
  assert.equal(b.schema, 2)
  assert.equal(b.scope, 'isolated-v2-loopback-win-upgrade')
  assert.equal(b.baseSha, baseSha)
  assert.match(b.runId, /^[1-9][0-9]{{0,19}}$/)
  for (const sha of [b.clientSha, b.targetSha, b.probeSha]) assert.match(sha, /^[0-9a-f]{{40}}$/)
  assert.equal(new Set([b.clientSha, b.targetSha, baseSha]).size, 3)
  for (const sha of [b.baseInstallerSha256, b.targetInstallerSha256, b.targetBinarySha256, b.targetRawBinarySha256, b.clientBinarySha256]) assert.match(sha, /^[0-9a-f]{{64}}$/)
  assert.notEqual(b.baseInstallerSha256, b.targetInstallerSha256)
  assert.notEqual(b.clientBinarySha256, b.targetBinarySha256)
  assert.notEqual(b.targetRawBinarySha256, b.targetBinarySha256)
}}"""),
("  installation: i,","  binding,\n  installation: i,"),
("  assert.equal(i.status, 'passed')",
 "  validateBinding(binding)\n  const { targetInstallerSha256: targetHash, targetBinarySha256: imageHash } = binding\n  assert.equal(i.status, 'passed')\n  assert.equal(i.sourceSha, binding.baseSha)\n  assert.equal(s.harnessSha, binding.probeSha)\n  assert.equal(i.inAppTarget.sourceSha, binding.targetSha)"),
(f"  assert.equal(i.inAppFixture.sourceSha, '{oldclient}')","  assert.equal(i.inAppFixture.sourceSha, binding.clientSha)\n  assert.equal(i.inAppFixture.sha256, binding.clientBinarySha256)"),
(f"    '{basedigest}',","    binding.baseInstallerSha256,"),
("Instrumented beta.10 native UI updater to existing exact beta.11 test package","Instrumented beta.10 native UI updater to exact same-run beta.11 test package"),
("  const [directory, artifactPath] = process.argv.slice(2)",
 """  const [directory, artifactPath, bindingPath, ...rest] = process.argv.slice(2)
  assert.deepEqual(rest, [])
  assert((await stat(bindingPath)).size <= 4096)
  const binding = JSON.parse((await readFile(bindingPath, 'utf8')).replace(/^\\uFEFF/, ''))
  validateBinding(binding)
  const targetHash = binding.targetInstallerSha256"""),
("  const evidence = {}","  const evidence = { binding }"),
("  const artifact = await readFile(artifactPath)","  assert((await stat(artifactPath)).size < 32 * 1024 * 1024)\n  const artifact = await readFile(artifactPath)"),
])
alter('in-app-update-contract.test.mjs',[
("import { verifyInApp, targetHash }", "import { verifyInApp }"),
(f"  image = '{imagedigest}'", f"  image = 'b'.repeat(64), targetHash = 'c'.repeat(64)\nconst binding = {{schema:2,scope:'isolated-v2-loopback-win-upgrade',baseSha:'{BASE}',targetSha:'d'.repeat(40),clientSha:'e'.repeat(40),probeSha:'f'.repeat(40),runId:'12345',baseInstallerSha256:'d'.repeat(64),targetInstallerSha256:targetHash,targetBinarySha256:image,targetRawBinarySha256:'a'.repeat(64),clientBinarySha256:h}}"),
("    installation: {","    binding: structuredClone(binding),\n    installation: {\n      sourceSha: binding.baseSha,"),
(f"sourceSha: '{oldclient}'","sourceSha: binding.clientSha"),
(f"sha256: '{basedigest}'","sha256: binding.baseInstallerSha256"),
("inAppTarget: { installer:", "inAppTarget: { sourceSha: binding.targetSha, installer:"),
("    supervisor: {\n      status: 'passed',","    supervisor: {\n      harnessSha: binding.probeSha,\n      status: 'passed',"),
("  'wrong target package':", """  'wrong fixture commit': (e) => (e.installation.inAppFixture.sourceSha = e.binding.baseSha),
  'wrong target commit': (e) => (e.installation.inAppTarget.sourceSha = e.binding.clientSha),
  'different test run checkout': (e) => (e.supervisor.harnessSha = e.binding.targetSha),
  'merged fixture identity': (e) => (e.binding.targetSha = e.binding.clientSha),
  'raw substituted for packaged image': (e) => (e.binding.targetRawBinarySha256 = e.binding.targetBinarySha256),
  'missing separately recorded raw image': (e) => (delete e.binding.targetRawBinarySha256),
  'wrong target package':"""),
])

# Distinct output is one-time and can be hashed before integration.
destination.mkdir()
data={'status':'staged-and-not-executed','baseSha':BASE,'recipeSha':HISTORICAL,'files':{}}
for relative,bytes_ in files.items():
    leaf=destination/relative
    leaf.parent.mkdir(parents=True,exist_ok=True)
    with leaf.open('xb') as stream:
        stream.write(bytes_)
    data['files'][relative]=hashlib.sha256(bytes_).hexdigest()
(destination/'harness-manifest.json').write_text(json.dumps(data,indent=2)+'\n',encoding='utf-8')
print(f"{destination}: staged {len(files)} reviewed source files, no executable")
