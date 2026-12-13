// Synthetic CLI boundary fixtures only. Never install, launch Milkup or assert native acceptance.
import assert from 'node:assert/strict'
import child from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { mkdirSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  installedDebOptions,
  installedDebReceipt,
  observePrivateWebKit,
} from '../helpers/installed-deb-receipt.mjs'

const variant = 'linux-deb-private'
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const source = 'a'.repeat(40)
const app = '/usr/bin/milkup-desktop'
const version = '2.0.0-beta.1'
const owner = { pid: 42, start: '101' }
const linux = { skip: process.platform !== 'linux' }

test('deb selection requires an explicit variant plus an independent lower-case pin', () => {
  assert.equal(installedDebOptions().variant, 'linux-deb')
  assert.throws(() => installedDebOptions('private'))
  for (const pin of [undefined, '', '0', 'A'.repeat(64)]) {
    assert.throws(() => installedDebOptions(variant, pin))
  }
  assert.throws(() => installedDebOptions('linux-deb', sha('pin')))
  assert.equal(installedDebOptions(variant, sha('pin')).manifestSha256, sha('pin'))
})

async function fixture(t, system = false) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'milkup-deb-test-'))
  t.after(() => fs.rm(dir, { force: true, recursive: true }))
  const binary = path.join(dir, 'test-app')
  await fs.writeFile(binary, 'app')
  const kind = system ? 'linux-deb' : variant
  const name = `milkup-${version}-${kind}-${source.slice(0, 12)}.deb`
  await fs.writeFile(path.join(dir, name), 'deb')
  const manifest = {
    schema: system ? 1 : 3,
    variant: kind,
    architecture: 'x86_64',
    status: 'built-not-installed',
    signed: false,
    releasePublished: false,
    installedAcceptance: 'not-run',
    rollbackAcceptance: 'not-run',
    sourceSha: source,
    version,
    installer: { name, bytes: 3, sha256: sha('deb') },
    ...(system
      ? { runtime: 'system-webkitgtk-4.1' }
      : {
          installSHA256: sha('install'),
          binding: { 'identity.json': sha('identity') },
        }),
  }
  const serialized = JSON.stringify(manifest)
  const pin = sha(serialized)
  await fs.writeFile(path.join(dir, 'manifest.json'), serialized)
  const proof = {
    sourceSha: source,
    variant,
    manifestSHA256: pin,
    version,
    deb: sha('deb'),
    identitySHA256: sha('identity'),
    installSHA256: sha('install'),
    appELFSHA256: sha('app'),
    installedBytesChecked: true,
    nativePdfTested: false,
  }
  const runtime = {
    sourceSha: source,
    manifestSHA256: pin,
    nativePdfTested: false,
    owner: { ...owner, start: 101, sha256: sha('app') },
    webProcesses: [{ pid: 43 }],
  }
  const db = { owner: 'milkup', status: 'install ok installed ' + version + ' amd64' }
  const args = ['--directory', dir, '--sha', source, '--manifest-sha', pin]
  const calls = []
  const actual = fs.realpath
  t.mock.method(fs, 'realpath', (value) => actual(value === app ? binary : value))
  t.mock.method(child, 'execFileSync', (command, argv, opts) => {
    assert.equal(opts.env.PATH, '/usr/bin:/bin')
    if (command === '/usr/bin/python3') {
      assert(!system)
      const maps = argv[3] !== 'verify'
      const script = maps
        ? '../helpers/private_webkit_maps.py'
        : '../../scripts/release/private_webkit.py'
      assert.deepEqual(argv, [
        '-I',
        '-B',
        fileURLToPath(new URL(script, import.meta.url)),
        ...(maps
          ? [...args, '--owner', '42', '--start', '101']
          : ['verify', ...args, '--installed']),
      ])
      calls.push(maps ? 'observe' : 'verify')
      return JSON.stringify(maps ? runtime : proof)
    }
    if (command === 'dpkg-deb') {
      assert.equal(argv[1], path.join(dir, name))
      if (argv[0] === '-x') {
        assert(system, 'Private member must be checked by the pinned streamed verifier')
        mkdirSync(path.join(argv[2], 'usr/bin'), { recursive: true })
        writeFileSync(path.join(argv[2], app), 'app')
        calls.push('unpack')
        return
      }
      return { Package: 'milkup', Architecture: 'amd64', Version: version }[argv[2]]
    }
    assert.equal(command, 'dpkg-query')
    return argv[0] === '-S' ? db.owner + ': ' + app : db.status
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  const check = (opts = system ? {} : { variant, manifestSha256: pin }) =>
    installedDebReceipt(dir, source, binary, opts)
  return { dir, binary, pin, calls, check, proof, runtime, db }
}

test(
  'deb selection never infers private or falls back to system on a bad binding',
  linux,
  async (t) => {
    const f = await fixture(t)
    await assert.rejects(f.check({}))
    await assert.rejects(f.check({ variant, manifestSha256: sha('other') }), /digest mismatch/)
    assert.deepEqual(f.calls, [])
    for (const [key, bad] of Object.entries({
      sourceSha: 'b'.repeat(40),
      variant: 'linux-deb',
      installedBytesChecked: false,
      nativePdfTested: true,
      manifestSHA256: sha('bad'),
      identitySHA256: sha('bad'),
      installSHA256: sha('bad'),
      appELFSHA256: sha('bad'),
      deb: sha('bad'),
    })) {
      const original = f.proof[key]
      f.proof[key] = bad
      await assert.rejects(f.check(), { name: 'AssertionError' })
      f.proof[key] = original
    }
    f.db.owner = 'other'
    await assert.rejects(f.check())
    f.db.owner = 'milkup'
    f.db.status = 'install ok installed ' + version + ' arm64'
    await assert.rejects(f.check())
    assert(f.calls.every((entry) => entry === 'verify'))
  },
)

test(
  'deb selection preserves the system-only schema 1 path and extracted ELF comparison',
  linux,
  async (t) => {
    const f = await fixture(t, true)
    const result = await f.check()
    assert.equal(result.privateWebKit, undefined)
    assert.equal(result.executableSha256, sha('app'))
    await assert.rejects(f.check({ variant, manifestSha256: f.pin }))
    await fs.writeFile(f.binary, 'changed')
    await assert.rejects(f.check())
    assert.deepEqual(f.calls, ['unpack', 'unpack'])
  },
)

test(
  'deb observation requires the pinned application, its exact lifetime and live descendants',
  linux,
  async (t) => {
    const f = await fixture(t)
    const result = await f.check()
    assert.deepEqual(observePrivateWebKit(result, owner), f.runtime)
    assert.deepEqual(f.calls, ['verify', 'observe'])
    assert.throws(() => observePrivateWebKit(result, { pid: 42 }))
    for (const [key, value] of Object.entries({ pid: 41, start: 102, sha256: sha('different') })) {
      const prior = f.runtime.owner[key]
      f.runtime.owner[key] = value
      assert.throws(() => observePrivateWebKit(result, owner))
      f.runtime.owner[key] = prior
    }
    f.runtime.webProcesses = []
    assert.throws(() => observePrivateWebKit(result, owner))
  },
)

test(
  'deb P7 preflight binds schema 3 without producing any runtime or completion claim',
  linux,
  async (t) => {
    const f = await fixture(t)
    const archivePath = path.join(f.dir, 'archive')
    const archive = JSON.stringify({
      manifest: { id: 'milkup.outline', host: 'worker', permissions: ['document:read'], version },
    })
    await fs.writeFile(archivePath, archive)
    const output = path.join(f.dir, 'plan')
    const original = { env: process.env, argv: process.argv }
    t.after(() => Object.assign(process, original))
    process.env = {
      ...process.env,
      MILKUP_NATIVE_EVIDENCE_DIR: output,
      TAURI_APP_PATH: f.binary,
      MILKUP_NATIVE_EXPECTED_BINARY_SHA256: sha('app'),
      MILKUP_PLUGIN_ARCHIVE: archivePath,
      MILKUP_PLUGIN_ARCHIVE_SHA256: sha(archive),
      MILKUP_P7_OUTLINE_VERSION: version,
      MILKUP_P7_OUTLINE_CASE: 'ordinary',
      MILKUP_P7_OUTLINE_PHASE: 'smoke',
      MILKUP_CANDIDATE_DIR: f.dir,
      MILKUP_CANDIDATE_SHA: source,
      MILKUP_CANDIDATE_VARIANT: variant,
      MILKUP_CANDIDATE_MANIFEST_SHA256: f.pin,
    }
    process.argv = [process.execPath, 'outline', '--preflight']
    t.mock.method(process, 'exit', (status) => {
      throw Error('preflight exit ' + status)
    })
    await assert.rejects(
      import('./tauri-p7-outline-performance.mjs?no-selector'),
      /requires --installed-deb/,
    )
    process.argv.push('--installed-deb')
    await assert.rejects(import('./tauri-p7-outline-performance.mjs?private'), /preflight exit 0/)
    const plan = JSON.parse(await fs.readFile(path.join(output, 'plan.json')))
    assert.deepEqual(plan.installedPackage.privateWebKit, f.proof)
    assert.equal(plan.nativePdfTested, false)
    assert.deepEqual(f.calls, ['verify'])
    assert.deepEqual((await fs.readdir(output)).sort(), [
      'empty.md',
      'harness.mjs',
      'outline.md',
      'plan.json',
    ])
    await fs.writeFile(path.join(output, 'completion.json'), 'stale')
    await assert.rejects(
      import('./tauri-p7-outline-performance.mjs?stale'),
      /evidence directory must be empty/,
    )
    assert.equal(await fs.readFile(path.join(output, 'completion.json'), 'utf8'), 'stale')
  },
)

test(
  'deb window binding requires the same new X11 window and process after readiness',
  linux,
  async (t) => {
    const { startProduction } = await import('../helpers/native-production.mjs')
    const out = await fs.mkdtemp(path.join(tmpdir(), 'milkup-window-test-'))
    t.after(() => fs.rm(out, { recursive: true, force: true }))
    let treeReads = 0,
      ids = '88',
      pid = process.pid
    t.mock.method(process, 'kill', () => assert.fail('unexpected signal'))
    t.mock.method(child, 'execFileSync', (cmd, args) => {
      if (cmd === 'xwininfo')
        return treeReads++ % 2 ? '0x58 "milkup": ("milkup-desktop" "milkup-desktop")' : ''
      if (cmd === 'xprop') return '_NET_WM_PID(CARDINAL) = ' + process.pid
      assert.equal(cmd, 'xdotool')
      if (args[0] === 'search') return ids
      if (args[0] === 'getwindowpid') return String(pid)
      assert.equal(args[0], 'windowfocus')
    })
    syncBuiltinESMExports()
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
    })
    t.mock.method(globalThis, 'fetch', async (url) => {
      const value = url.endsWith('/session')
        ? { sessionId: 'synthetic' }
        : url.endsWith('/screenshot')
          ? ''
          : {
              path: '/empty',
              loading: 'ready',
              url: 'tauri://localhost',
              scripts: [],
              developmentProbe: 'undefined',
            }
      return { ok: true, json: async () => ({ value }) }
    })
    const start = () => startProduction('/empty', out, { diagnostics: false, bindWindow: true })
    const result = await start()
    assert.equal(result.windowOwner.pid, process.pid)
    assert.equal(result.windowOwner.windowId, 88)
    assert.match(result.windowOwner.start, /^[0-9]+$/)
    await result.close()
    ids = '88\n89'
    await assert.rejects(start(), /Ambiguous/)
    ids = '89'
    await assert.rejects(start(), /Unexpected installed/)
    ids = '88'
    pid++
    await assert.rejects(start(), /owner changed/)
  },
)
