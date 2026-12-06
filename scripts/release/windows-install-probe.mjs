import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const source = 'f356161af80534cb6ca8f2c18bcbc98d484757d5'
export const requestPath = 'release/windows-install-probe-request.json'
export const marker = '[windows-v2-install-smoke-once]'
const workflow = '.github/workflows/windows-v2-install-probe.yml'
export const setupPaths = [workflow, 'scripts/release/windows-install-probe.mjs', 'scripts/release/windows-install-probe.test.mjs'].sort()
const variants = ['windows-standard', 'windows-offline']

export function admit({ event, env, head, parents, grandparents, requestDelta, setupDelta, request }) {
  assert.equal(env.GITHUB_REPOSITORY, 'Auto-Plugin/milkup')
  assert.equal(event.repository.full_name, env.GITHUB_REPOSITORY)
  assert.equal(env.GITHUB_WORKFLOW_REF, env.GITHUB_REPOSITORY + '/' + workflow + '@refs/heads/v2')
  assert.equal(env.GITHUB_REF, 'refs/heads/v2')
  assert.equal(event.ref, env.GITHUB_REF)
  assert.equal(env.GITHUB_EVENT_NAME, 'push')
  assert.equal(env.GITHUB_ACTIONS, 'true')
  assert.equal(env.RUNNER_ENVIRONMENT, 'github-hosted')
  assert.equal(env.RUNNER_OS, 'Windows')
  assert.equal(env.GITHUB_RUN_ATTEMPT, '1')
  assert.equal(event.forced, false)
  assert.equal(event.created, false)
  assert.equal(event.deleted, false)
  assert.equal(event.head_commit.id, head)
  assert.equal(event.head_commit.message.split(/\r?\n/, 1)[0], marker)
  assert.match(head, /^[a-f0-9]{40}$/)
  assert.match(event.before, /^[a-f0-9]{40}$/)
  assert.notEqual(event.before, head)
  assert.equal(env.GITHUB_SHA, head)
  assert.equal(event.after, head)
  assert.deepEqual(parents, [event.before])
  assert.deepEqual(grandparents, [source])
  assert.deepEqual(requestDelta, ['A\t' + requestPath])
  assert.deepEqual([...setupDelta].sort(), setupPaths.map(p => 'A\t' + p))
  assert.deepEqual(request, { schema: 1, sourceSha: source, expectedParent: event.before, mode: 'hosted-runner-account-install-smoke', variants, uploadPackages: false, publish: false })
}

export function summarize(record, candidate, sourceSha, variant, selectedInstallerHash) {
  assert.ok(variants.includes(variant))
  assert.equal(sourceSha, source)
  assert.equal(record.status, 'passed')
  assert.equal(record.sourceSha, sourceSha)
  assert.equal(record.variant, variant)
  assert.equal(record.forcedCleanup, false)
  assert.equal(record.guiAcceptance, 'window-smoke-only')
  assert.equal(record.missingRuntime, 'not-run')
  assert.equal(record.offlineRuntimeProvisioning, 'not-run')
  assert.equal(record.upgrade, 'not-run')
  assert.equal(candidate.status, 'built-not-installed')
  assert.equal(candidate.sourceSha, sourceSha)
  assert.equal(candidate.variant, variant)
  assert.equal(candidate.signed, false)
  assert.equal(candidate.releasePublished, false)
  assert.match(selectedInstallerHash, /^[0-9a-f]{64}$/)
  assert.equal(candidate.installer.sha256, selectedInstallerHash)
  assert.equal(record.receipt.installer.sha256, selectedInstallerHash)
  assert.equal(record.receipt.installer.bytes, candidate.installer.bytes)
  assert.match(record.installedBinary.sha256, /^[0-9a-f]{64}$/)
  const phases = record.phases.map(x => x.name)
  const required = ['verified-installer', 'native-window-observed', 'normal-close', 'uninstall-and-document-preservation']
  let previous = -1
  for (const phase of required) {
    const at = phases.indexOf(phase)
    assert.ok(at > previous && phases.lastIndexOf(phase) === at, phase)
    previous = at
  }
  assert.equal(record.phases.find(x => x.name === 'normal-close').detail.exitCode, 0)
  assert.equal(record.phases.find(x => x.name === 'uninstall-and-document-preservation').detail.applicationRemoved, true)
  return { status:'passed-hosted-runner-account-install-window-close-uninstall', sourceSha, variant, installerSha256:selectedInstallerHash, installedBinarySha256:record.installedBinary.sha256, bytes:candidate.installer.bytes, missingRuntime:'not-run', upgrade:'not-run', rollback:'not-run' }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [action, ...args] = process.argv.slice(2)
  const json = file => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  if (action === 'admit') {
    const git = (...a) => execFileSync('git', a, { encoding:'utf8' }).trim()
    const lines = rev => git('diff-tree','--no-commit-id','--name-status','--no-renames','-r',rev).split(/\r?\n/)
    const event = json(process.env.GITHUB_EVENT_PATH)
    admit({event, env:process.env, head:git('rev-parse','HEAD'), parents:git('show','-s','--format=%P','HEAD').split(' '), grandparents:git('show','-s','--format=%P','HEAD^').split(' '), requestDelta:lines('HEAD'), setupDelta:lines('HEAD^'), request:json(requestPath)})
    console.log('Verified exact probe request; retained source identity ' + source)
  } else {
    assert.equal(action, 'summary')
    assert.equal(args.length, 5)
    console.log(JSON.stringify(summarize(json(args[0]), json(args[1]), args[2], args[3], args[4])))
  }
}
