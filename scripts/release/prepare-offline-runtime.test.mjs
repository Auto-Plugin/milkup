import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { resolveOfflineDownload } from './prepare-offline-runtime.mjs'

const pin = JSON.parse(
  await readFile(new URL('./windows-webview2-runtime.json', import.meta.url), 'utf8'),
)

function headSequence(...responses) {
  const calls = []
  async function fetchImpl(url, options) {
    calls.push({ url: String(url), method: options.method, redirect: options.redirect })
    const reply = responses.shift()
    if (!reply) throw new Error('Unexpected extra network request')
    if (reply instanceof Error) throw reply
    const response = new Response(null, {
      status: reply.status,
      headers: reply.location === undefined ? {} : { location: reply.location },
    })
    Object.defineProperty(response, 'url', { value: String(url) })
    return response
  }
  return { calls, fetchImpl }
}
const discovery = { url: pin.discoveryUrl, method: 'HEAD', redirect: 'manual' }
const download = { url: pin.downloadUrl, method: 'HEAD', redirect: 'manual' }

test('each supported discovery redirect is followed by exactly one manual HEAD to the pinned file', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const { fetchImpl, calls } = headSequence(
      { status, location: pin.downloadUrl },
      { status: 200 },
    )
    assert.equal(await resolveOfflineDownload(pin, fetchImpl), pin.downloadUrl)
    assert.deepEqual(calls, [discovery, download])
  }
})

test('missing or changed discovery Location fails before contacting the download host', async () => {
  for (const location of [
    undefined,
    pin.downloadUrl + '?other=1',
    'https://example.invalid/foreign.exe',
  ]) {
    const { fetchImpl, calls } = headSequence({ status: 302, location })
    await assert.rejects(() => resolveOfflineDownload(pin, fetchImpl))
    assert.deepEqual(calls, [discovery])
  }
})

test('discovery requires an explicit supported redirect even when Location is the pinned file', async () => {
  for (const status of [200, 300, 304, 404]) {
    const { fetchImpl, calls } = headSequence({ status, location: pin.downloadUrl })
    await assert.rejects(() => resolveOfflineDownload(pin, fetchImpl))
    assert.deepEqual(calls, [discovery])
  }
})

test('the pinned endpoint must return 200 directly and never leads to a third request', async () => {
  for (const status of [204, 206, 302, 404]) {
    const { fetchImpl, calls } = headSequence(
      { status: 302, location: pin.downloadUrl },
      { status, location: 'https://example.invalid/next' },
    )
    await assert.rejects(() => resolveOfflineDownload(pin, fetchImpl))
    assert.deepEqual(calls, [discovery, download])
  }
})

test('connection failures at either stage reject without an unverified fallback', async () => {
  const offline = new TypeError('simulated connection unavailable')
  const first = headSequence(offline)
  await assert.rejects(() => resolveOfflineDownload(pin, first.fetchImpl))
  assert.deepEqual(first.calls, [discovery])
  const second = headSequence({ status: 307, location: pin.downloadUrl }, offline)
  await assert.rejects(() => resolveOfflineDownload(pin, second.fetchImpl))
  assert.deepEqual(second.calls, [discovery, download])
})
