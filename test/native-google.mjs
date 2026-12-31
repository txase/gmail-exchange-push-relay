// Exercise the deployed Google module in workerd, including native fetch. All
// outbound requests terminate in the local test service, never at Google.
import { transferService, testTransfers } from './native-transfer.mjs'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import { strict as assert } from 'node:assert'
const conf = JSON.parse(readFileSync('wrangler.jsonc'))
const script = (
  await build({
    entryPoints: ['test/native-fixture.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    mainFields: ['module', 'main'],
    external: ['node:*', 'cloudflare:workers'],
  })
).outputFiles[0].text
const calls = []
const m = new Miniflare(
  convertV4MiniflareOptions({
    modules: true,
    script,
    compatibilityDate: conf.compatibility_date,
    compatibilityFlags: conf.compatibility_flags,
    durableObjects: {
      TRANSFER: { className: 'TransferTest', useSQLite: true },
      RECEIPTS: { className: 'ReceiptTest', useSQLite: true },
    },
    outboundService: async (req) => {
      const url = new URL(req.url)
      calls.push(url.hostname + url.pathname)
      const deny = () => Response.redirect('https://forbidden.invalid/', 307)
      if (url.hostname === 'oauth2.googleapis.com') {
        assert.equal(req.method, 'POST')
        assert(req.headers.get('content-type').includes('application/x-www-form-urlencoded'))
        const body = new URLSearchParams(await req.text())
        if (body.get('code') === 'redirect') return deny()
        if (body.has('code')) {
          assert.equal(body.get('code'), 'synthetic/abc+def=')
          assert.equal(body.get('code_verifier'), 'verifier')
        } else assert.equal(body.get('refresh_token'), 'refreshtest')
        return Response.json({
          scope: 'https://www.googleapis.com/auth/gmail.modify',
          access_token: body.has('code') ? 'first' : 'second',
          refresh_token: 'refreshtest',
          expires_in: 3600,
        })
      }
      assert.equal(url.hostname, 'gmail.googleapis.com')
      if (req.headers.get('authorization') === 'Bearer transfer') return transferService(req, url)
      if (url.pathname.endsWith('/messages/send')) {
        assert.equal(req.method, 'POST')
        return Response.json({ id: 'sent' })
      }
      assert.equal(
        req.headers.get('authorization'),
        url.pathname.endsWith('/profile') ? 'Bearer first' : 'Bearer second',
      )
      if (url.pathname.endsWith('/redirect')) return deny()
      if (url.pathname.endsWith('/profile')) return Response.json({ emailAddress: 'user@example.org' })
      if (url.pathname.endsWith('/watch')) {
        const watch = await req.json()
        assert.equal(watch.topicName, 'projects/relay-fixture/topics/gmail-relay')
        assert.equal(watch.labelIds, undefined)
        return Response.json({ expiration: String(Date.now() + 86400000) })
      }
      if (url.pathname.endsWith('/messages')) {
        const labels = url.searchParams.getAll('labelIds')
        if (labels.length === 2) {
          assert.deepEqual(labels, ['INBOX', 'UNREAD'])
          return Response.json({ messages: [{ id: 'abc' }, { id: 'older' }] })
        }
        assert.deepEqual(labels, ['INBOX'])
        return Response.json({ messages: [{ id: 'abc' }] })
      }
      throw Error('Unexpected URL')
    },
  }),
)
try {
  const r = await m.dispatchFetch('https://localhost/test')
  assert.equal(r.status, 200)
  assert.deepEqual(await r.json(), {
    account: 'user@example.org',
    watch: true,
    list: ['abc'],
    unread: ['abc', 'older'],
    noTokenRedirect: true,
    noDataRedirect: true,
  })
  assert.equal(calls.length, 8)
  console.log(
    'PASS native workerd fetch: token exchange, Gmail profile, token refresh, watch, list, both 307 responses blocked. Stubbed destinations only.',
  )
  const ns = await m.getDurableObjectNamespace('RECEIPTS')
  const result = await ns.get(ns.idFromName('test')).fetch('https://localhost/receipts')
  assert.equal(result.status, 200)
  assert.deepEqual(await result.json(), {
    protectedAtCutoff: 2,
    expiredAfterCutoff: 0,
    before: 130,
    middle: 66,
    after: 0,
    replayed: true,
    remaining: 256 + 9 + 10,
    wrapped: true,
    unrelated: true,
  })
  assert.equal(calls.filter((path) => path.endsWith('/messages/send')).length, 9)
  console.log('PASS SQLite receipt cleanup past 256 fresh entries, wraparound and send replay')
  await testTransfers(m)
} finally {
  await m.dispose()
}
