// Observe only the copied, bounded JSON receipts. No launch, write, network, or raw-log disclosure.
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const source = 'f356161af80534cb6ca8f2c18bcbc98d484757d5'
const workflow = 'Auto-Plugin/milkup/.github/workflows/windows-v2-in-app-upgrade-probe.yml@refs/heads/v2'
const receipts = Object.freeze({
  installation: ['installation.json', 2 * 1024 * 1024],
  ui: ['in-app-update-ui.json', 512 * 1024],
  endpoint: ['endpoint-report.json', 128 * 1024],
  supervisor: ['standard-repair-supervisor.json', 512 * 1024],
  child: ['child-error.json', 64 * 1024],
})
const own = (x, k) => x !== null && typeof x === 'object' && Object.hasOwn(x, k)
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x) ? x : null
const allowed = (x, options) => options.includes(x) ? x : 'unknown'
const bool = x => typeof x === 'boolean' ? x : null
const boundedArray = (x, max) => Array.isArray(x) && x.length <= max ? x : null
const count = (x, max) => boundedArray(x, max)?.length ?? null
const countClass = (x, max) => Number.isSafeInteger(x) && x >= 0 && x <= max ? (x === 0 ? 'none' : 'remaining') : 'unknown'
const code = x => Number.isInteger(x) && x >= -2147483648 && x <= 4294967295 ? (x === 0 ? 'zero' : 'nonzero') : 'unknown'
const sameFile = (a, b) => process.platform === 'win32' ? path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase() : a === b

async function copiedJson(root, name, max) {
  let fd
  try {
    const file = path.join(root, name)
    const before = await lstat(file)
    if (!before.isFile() || before.isSymbolicLink() || !sameFile(await realpath(file), file)) return { state:'unsafe' }
    if (before.size < 1 || before.size > max) return { state:'size-rejected' }
    fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const after = await fd.stat()
    if (!after.isFile() || after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size) return { state:'unsafe' }
    const bytes = Buffer.alloc(after.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length-offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (offset !== after.size) return { state:'changing' }
    try {
      const value = object(JSON.parse(new TextDecoder('utf-8', { fatal:true }).decode(bytes.subarray(0, offset))))
      return value ? { state:'read', value } : { state:'invalid-json' }
    } catch {
      return { state:'invalid-json' }
    }
  } catch (error) {
    return { state:error?.code === 'ENOENT' ? 'absent' : 'unreadable' }
  } finally {
    // A close error must not print an OS-dependent path or evidence contents.
    if (fd) await fd.close().catch(() => {})
  }
}

const uiTimeouts = new Map([
  ['owned WebView ready','owned-webview-ready-timeout'],
  ['exact prepared document','owned-document-timeout'],
  ['manifest-signature','manifest-signature-state-timeout'],
  ['verified manifest available','verified-manifest-state-timeout'],
  ['download-http','download-error-state-timeout'],
  ['artifact-signature','artifact-signature-state-timeout'],
  ['real downloaded verified package ready','verified-download-state-timeout'],
  ['protected native-host install prompt','protected-install-prompt-timeout'],
  ['protected install saved exact pending document','protected-save-timeout'],
  ['real final caret','editor-caret-timeout'],
  ['real typed edit after failed update','editor-dirty-state-timeout'],
  ['failure left old editor usable and saving exact bytes','editor-save-timeout'],
])

function uiError(value) {
  if (typeof value !== 'string' || value.length > 8192) return 'not-reported'
  const s = value.replace(/^Error: /,'')
  if (s.startsWith('Timed out: ')) {
    const label=s.slice('Timed out: '.length)
    if (label.startsWith('visible real click target ')) return 'visible-click-target-timeout'
    return uiTimeouts.get(label) ?? 'other-ui-wait-timeout'
  }
  if (s === 'TypeError: fetch failed') return 'fetch-failed'
  if (s.startsWith('TimeoutError: ')) return 'request-timeout'
  if (s.startsWith('AssertionError [ERR_ASSERTION]: Complete health check exceeded 180 seconds')) return 'ui-budget-exceeded'
  if (s.startsWith('AssertionError [ERR_ASSERTION]')) return 'ui-assertion'
  if (s.startsWith('{')) {
    try {
      const reported = object(JSON.parse(s))
      switch (reported?.value?.error ?? reported?.error) {
        case 'session not created': return 'driver-session-not-created'
        case 'invalid session id': return 'driver-invalid-session'
        case 'javascript error': return 'driver-dom-error'
        case 'script timeout': return 'driver-script-timeout'
        case 'unknown command': return 'driver-unknown-command'
      }
    } catch {}
  }
  return 'other-ui-failure'
}

function attemptedRoute(value) {
  if (value === null) return 'none-observed'
  if (!object(value) || typeof value.route !== 'string' || value.route.length > 180) return 'not-reported'
  if (value.method === 'POST' && value.route === '/session') return 'session-create'
  if (value.method !== 'POST') return 'other-driver-route'
  // Match absolute route classes without echoing the session identifier.
  const match = /^\/session\/([0-9A-Za-z-]{1,128})\/(actions|execute\/sync|timeouts)$/.exec(value.route)
  if (!match || match[1] === 'undefined' || match[1] === 'null') return 'other-driver-route'
  return { actions:'actions', 'execute/sync':'dom-observation', timeouts:'session-timeouts' }[match[2]]
}
const phaseLabels = [
  'pre-existing-evergreen-before-base-install','verified-installer','maintenance-start','maintenance-exit','in-app-certificate-tool','application-start',
  'native-window-observed','health-node-exit','real-document-plugin-health','close-exit-observation','normal-close',
  'in-app-old-process','in-app-ui-exit','in-app-old-normal-exit','in-app-old-detach','in-app-automatic-restart',
  'in-app-restart-detach-start',
  'in-app-restart-discovery-start',
  'in-app-restart-candidate-found',
  'in-app-restart-identity-observed',
  'in-app-restart-token-verified',
  'in-app-restart-hash-observed',
  'in-app-restart-state-inspection',
  'in-app-restart-native-health-start',
  'in-app-restarted-native-window-observed','in-app-restarted-close-exit-observation','in-app-restarted-normal-close',
]
function preExistingRuntime(phases) {
  const matches=phases?.map((p,i)=>[p,i]).filter(([p])=>p?.name==='pre-existing-evergreen-before-base-install')
  if (matches?.length!==1 || matches[0][0]?.detail?.scope!=='present-not-provisioned') return null
  const install=phases.findIndex(p=>p?.name==='verified-installer')
  return install===-1 || matches[0][1]<install ? true : null
}
const lastPhase = phases => phases?.length ? allowed(phases.at(-1)?.name, phaseLabels) : 'not-reported'
const restartProgress = new Map([
  ['in-app-old-normal-exit','old-normal-exit-recorded'],
  ['in-app-old-detach','driver-detach-failure-recorded'],
  ['in-app-restart-detach-start','driver-detach-started'],
  ['in-app-restart-discovery-start','candidate-discovery-started'],
  ['in-app-restart-candidate-found','unique-new-candidate-observed'],
  ['in-app-restart-identity-observed','token-observation-completed'],
  ['in-app-restart-token-verified','owned-standard-token-verified'],
  ['in-app-restart-hash-observed','installed-byte-hash-observed'],
  ['in-app-restart-state-inspection','after-restart-state-check-started'],
  ['in-app-restart-native-health-start','after-restart-native-health-started'],
  ['in-app-automatic-restart','bound-restart-recorded'],
])
function restartDiagnostic(phases) {
  const checkpoint = phases?.findLast(p => restartProgress.has(p?.name))
  const hashes = phases?.filter(p => p?.name === 'in-app-restart-hash-observed')
  const detail = hashes?.length === 1 ? object(hashes[0]?.detail) : null
  return {
    checkpoint:restartProgress.get(checkpoint?.name) ?? 'not-reported',
    installedBytesMatchTarget:bool(detail?.sameAsBoundTarget),
    installedBytesMatchRawTarget:bool(detail?.sameAsRawTarget),
    installedBytesMatchOldFixture:bool(detail?.sameAsOldFixture),
  }
}
const uniqueUiPhase = phases => {
  const rows = phases?.filter(p => p?.name === 'in-app-ui-exit')
  return rows?.length === 1 ? object(rows[0].detail) : null
}
const hasTrueString = x => typeof x === 'string' && x.length > 0
function uiExit(value) {
  const proc = object(value)
  const timeout = bool(proc?.timedOut)
  const done = bool(proc?.exited)
  const started = bool(proc?.started)
  const exitCode = code(proc?.exitCode)
  let outcome = 'not-reported'
  if (timeout === true) outcome = 'outer-node-deadline'
  else if (proc?.captureExceeded === true) outcome = 'outer-capture-limit'
  else if (started === false) outcome = 'did-not-start'
  else if (done === true && exitCode === 'nonzero') outcome = 'nonzero-exit'
  else if (done === true && exitCode === 'zero' && proc?.streamsDrained === false) outcome = 'exit-with-incomplete-capture'
  else if (done === true && exitCode === 'zero') outcome = 'zero-exit'
  return { outcome, started, exited:done, timedOut:timeout, exitCode,
    forcedNodeTermination:bool(proc?.forcedNodeTermination), streamsDrained:bool(proc?.streamsDrained) }
}

function endpointRequests(raw) {
  const entries = boundedArray(raw,64)
  if (!entries) return { observed:false, count:null, firstRequestSeen:null, scenarios:null }
  const scenarios = { badManifest:0, download503:0, badArtifact:0, validManifest:0, validArtifact:0, other:0 }
  for (const row of entries) {
    if (row?.method !== 'GET') { scenarios.other++; continue }
    if (row.mode === 'bad-manifest' && row.path === '/manifest.json' && row.status === 200) scenarios.badManifest++
    else if (row.mode === 'download-error' && row.path === '/candidate.exe' && row.status === 503) scenarios.download503++
    else if (row.mode === 'bad-artifact' && row.path === '/candidate.exe' && row.status === 200) scenarios.badArtifact++
    else if (row.mode === 'valid' && row.path === '/manifest.json' && row.status === 200) scenarios.validManifest++
    else if (row.mode === 'valid' && row.path === '/candidate.exe' && row.status === 200) scenarios.validArtifact++
    else scenarios.other++
  }
  return { observed:true, count:entries.length, firstRequestSeen:entries.length > 0, scenarios }
}

function childCategory(value) {
  if (typeof value !== 'string' || value.length > 8192) return 'not-reported'
  const text=value.replace(/\x1B\[[0-9;]*m/g, '')
  for (const [label, result] of [
    ['Real in-app update UI failed','ui-stage-failed'],
    ['Scoped HTTPS endpoint unavailable','fixture-endpoint-unavailable'],
    ['No automatic application restart','automatic-restart-not-observed'],
    ['Ambiguous restarted application','automatic-restart-ambiguous'],
    ['Restarted token mismatch','restarted-token-mismatch'],
    ['Restarted image is not exact accepted beta.11 target','restarted-image-mismatch'],
    ['Updater did not normally exit old application','old-app-did-not-normally-exit'],
    ['Endpoint did not stop normally','endpoint-did-not-normally-stop'],
    ['Endpoint process failed','endpoint-process-failed'],
    ['Exact child identity gate failed','child-identity-gate-failed'],
    ['Existing interactive desktop inaccessible','child-desktop-unavailable'],
  ]) if (text.includes(label)) return result
  return 'other-child-error'
}

export function projectEvidence(records) {
  const i=records.installation?.value
  const ui=records.ui?.value
  const e=records.endpoint?.value
  const s=records.supervisor?.value
  const supervisor=object(s?.supervisor)
  const phases=boundedArray(i?.phases,512)
  const error=object(records.child?.value)
  // catch may take its own state probe, which overwrites lastRequest. Never
  // infer a failed original request from that cleanup probe.
  const snapshot = own(ui,'diagnosticBeforeFailureProbe')
  const route = ui?.status === 'failed'
    ? (snapshot ? attemptedRoute(ui.diagnosticBeforeFailureProbe) : 'not-reported')
    : (own(ui,'lastRequest') ? attemptedRoute(ui.lastRequest) : 'not-reported')
  return {
    schema:1,
    scope:'diagnostic-only-not-an-acceptance-result',
    reads:Object.fromEntries(Object.keys(receipts).map(key=>[key, allowed(records[key]?.state,['absent','unsafe','size-rejected','changing','invalid-json','unreadable','read'])])),
    native:{
      status:allowed(i?.status,['running','failed','passed']),
      sourceMatchesExpected:hasTrueString(i?.sourceSha) ? i.sourceSha === source : null,
      baseVariant:allowed(i?.variant,['windows-standard','windows-offline']),
      evergreenPresentBeforeBaseInstall:preExistingRuntime(phases),
      missingRuntimeProvisioning:'not-run',
      externalNetworkIsolation:'not-tested',
      lastPhase:lastPhase(phases),
      restart:restartDiagnostic(phases),
      forcedProductCleanup:bool(i?.forcedCleanup),
      forcedEndpointCleanup:bool(i?.endpointForcedCleanup),
    },
    ui:{
      status:allowed(ui?.status,['running','failed','passed-ui-await-native-restart']),
      drivingRoute:route,
      beforeFailureProbeRecorded:snapshot,
      sessionRecorded:ui ? hasTrueString(ui.sessionId) : null,
      errorCategory:uiError(ui?.error),
      inputCount:count(ui?.inputs,100),
      rejectionCaseCount:count(ui?.cases,3),
      protectedInstallRequested:ui ? hasTrueString(ui.installRequestedAt) : null,
      process:uiExit(uniqueUiPhase(phases)),
    },
    endpoint:{
      status:allowed(e?.status,['starting','listening','closed','failed']),
      stopReason:allowed(e?.stopReason,['requested','deadline','failed']),
      requests:endpointRequests(e?.requests),
    },
    ownership:{
      summaryStatus:allowed(s?.status,['failed','passed']),
      childErrorCategory:childCategory(error?.error),
      accountDeleted:bool(s?.accountDeleted), profileDeleted:bool(s?.profileDeleted), stageRemoved:bool(s?.stageRemoved),
      outerJobEmpty:bool(supervisor?.jobEmpty),
      activeBeforeOuterCleanup:countClass(supervisor?.activeBeforeOuterCleanup,4096),
      supervisorCleanupErrors:count(s?.cleanupErrors,64),
      outerJobCleanupErrors:count(supervisor?.cleanupErrors,64),
    },
  }
}

export async function summarizeDirectory(directory) {
  let root
  try {
    if (!path.isAbsolute(directory)) throw Error('absolute evidence directory required')
    const st = await lstat(directory)
    root = await realpath(directory)
    if (!st.isDirectory() || st.isSymbolicLink() || !sameFile(root,directory)) {
      return projectEvidence(Object.fromEntries(Object.keys(receipts).map(k=>[k,{state:'unsafe'}])))
    }
  } catch (error) {
    return projectEvidence(Object.fromEntries(Object.keys(receipts).map(k=>[k,{state:error?.code === 'ENOENT'?'absent':'unreadable'}])))
  }
  const items = await Promise.all(Object.entries(receipts).map(async ([key,[file,max]])=>[key,await copiedJson(root,file,max)]))
  return projectEvidence(Object.fromEntries(items))
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const env=process.env
  const baseVariant=process.argv[2]
  if (process.platform !== 'win32' || process.argv.length !== 3 || !['windows-standard','windows-offline'].includes(baseVariant) || env.GITHUB_ACTIONS !== 'true' ||
      env.RUNNER_ENVIRONMENT !== 'github-hosted' || env.RUNNER_OS !== 'Windows' ||
      env.GITHUB_REPOSITORY !== 'Auto-Plugin/milkup' || env.GITHUB_REF !== 'refs/heads/v2' ||
      env.GITHUB_EVENT_NAME !== 'push' || env.GITHUB_RUN_ATTEMPT !== '1' || env.GITHUB_WORKFLOW_REF !== workflow ||
      !path.isAbsolute(env.RUNNER_TEMP ?? '')) {
    console.log(JSON.stringify({schema:1,scope:'diagnostic-only-not-an-acceptance-result',state:'not-admitted'}))
    process.exitCode=1
  } else {
    const report = JSON.stringify({ requestedBaseVariant:baseVariant,
      ...await summarizeDirectory(path.join(env.RUNNER_TEMP,'up-native-evidence-'+baseVariant)) })
    console.log(Buffer.byteLength(report) < 4096 ? report : '{"schema":1,"scope":"diagnostic-only-not-an-acceptance-result","state":"size-rejected"}')
  }
}
