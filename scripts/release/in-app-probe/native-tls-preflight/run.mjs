import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFile, writeFile, mkdir, mkdtemp, readdir } from 'node:fs/promises'
import { X509Certificate } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const payload = Buffer.from('inert UTF-8 bytes for TLS-only proof')
const support = 'scripts/release/test-support'
const names = ['accepted-manifest.json', 'endpoint-mode.txt', 'endpoint-report.json', 'public-fixture.json']
let phase = 'initialize'
try {
  assert.equal(process.platform, 'win32')
  const [layout, pwsh, native, ...rest] = process.argv.slice(2)
  assert.deepEqual(rest, [])
  assert([layout,pwsh,native].every(p => typeof p === 'string' && path.isAbsolute(p)))
  const testRoot = await mkdtemp(path.join(tmpdir(), 'milkup-native-tls-proof-'))
  for (const [variant, module] of [
    ['historical', 'in-app-update-server-ca-as-leaf.mjs'],
    ['corrected', 'in-app-update-server.mjs'],
  ]) {
    phase = variant + '-create'
    const directory = path.join(testRoot, variant)
    await mkdir(directory)
    const { startFixture } = await import(pathToFileURL(path.join(layout, support, module)))
    const fixture = await startFixture({artifact:payload, openssl:pwsh, directory, dotnetCertificate:true, maxMs:60000})
    const publicFile = path.join(directory, 'public-fixture.json')
    const current = () => readFile(path.join(directory, 'endpoint-report.json'), 'utf8').then(JSON.parse)
    try {
      const publicFixture = JSON.parse(await readFile(publicFile, 'utf8'))
      assert.equal(new X509Certificate(publicFixture.certificatePem).ca, true)
      assert(!publicFixture.certificatePem.includes('PRIVATE KEY'))
      const call = (action, expected) => new Promise((resolve,reject) => {
        const child = spawn(native,[publicFile,action],{
          windowsHide:true, timeout:12000, stdio:['ignore','pipe','ignore'],
        })
        let output = ''
        child.stdout.on('data',chunk => { output = (output + String(chunk)).slice(0,256) })
        child.once('error',reject)
        child.once('close',code => code === 0 && output.trim() === expected
          ? resolve() : reject(Error('Native TLS probe failed')))
      })
      phase = variant + '-before-http'
      if (variant === 'historical') {
        await call('ca-as-leaf-rejection', 'ca-leaf-rejected-before-http')
        assert.deepEqual((await current()).requests, [])
      } else {
        await call('untrusted-root', 'unknown-root-rejected-before-http')
        assert.deepEqual((await current()).requests, [])
        phase = variant + '-signed-http'
        await call('wrong-authority', 'https-reached-wrong-minisign-rejected')
        await writeFile(path.join(directory,'endpoint-mode.txt'),'valid')
        await call('valid-authority', 'https-reached-valid-minisign-accepted')
        assert.deepEqual((await current()).requests.map(r=>[r.method,r.path,r.mode,r.status]), [
          ['GET','/manifest.json','bad-manifest',200],
          ['GET','/manifest.json','valid',200],
        ])
      }
    } finally {
      await fixture.stop()
    }
    phase = variant + '-no-private-material'
    assert.equal((await current()).status, 'closed')
    assert.deepEqual((await readdir(directory)).sort(), names)
    for (const file of names) {
      assert(!(await readFile(path.join(directory,file),'utf8')).includes('PRIVATE KEY'))
    }
  }
  console.log('native-tls: CA-as-leaf and untrusted-root refused before HTTP; distinct leaf reaches HTTP; wrong Minisign rejected; valid Minisign verified; no private key files')
} catch {
  // Only a closed set of authored phases ever reaches the hosted public log.
  console.error('native-tls preflight failed at ' + phase)
  process.exitCode = 1
}
