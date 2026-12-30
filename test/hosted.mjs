// Run the production entry point at the pinned HTTPS origin without DNS,
// a deployment or any external requests. Chromium and workerd both have
// their own local transport. Only Google APIs are simulated.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { build } from 'esbuild'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { chromium } from 'playwright-core'
import { generateKeyPair, exportJWK, SignJWT } from 'jose'
import { deployment, productionOrigin } from '../scripts/deployment.mjs'

const config = deployment(JSON.parse(readFileSync('wrangler.jsonc')), 'test-account', null, 'a'.repeat(32))
const origin = productionOrigin(config)
const callback = origin + '/oauth/google/callback'
const project = 'mail-relay-test'
const emailAddress = 'one@example.org'
const key = () => randomBytes(32).toString('base64url')
const enrollment = key()
const { publicKey, privateKey } = await generateKeyPair('RS256')
const script = (
  await build({
    entryPoints: [config.main],
    bundle: true,
    write: false,
    platform: 'neutral',
    format: 'esm',
    mainFields: ['module', 'main'],
    external: ['node:*', 'cloudflare:workers'],
    loader: { '.html': 'text', '.sh': 'text' },
    define: config.define,
  })
).outputFiles[0].text
let watched = false
const relay = new Miniflare(
  convertV4MiniflareOptions({
    modules: true,
    script,
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    durableObjects: {
      MAIL: { className: 'Mailbox', useSQLite: true },
      ACCESS: { className: 'Access', useSQLite: true },
    },
    ratelimits: { AUTH_LIMIT: config.ratelimits[0] },
    bindings: {
      APPROVE_HASH: createHash('sha256').update(enrollment).digest('hex'),
      DEVICE_KEY: key(),
      VAULT_KEY: key(),
    },
    outboundService: async (req) => {
      const url = new URL(req.url)
      if (url.href === 'https://www.googleapis.com/oauth2/v3/certs')
        return Response.json({ keys: [{ ...(await exportJWK(publicKey)), kid: 'local', alg: 'RS256' }] })
      if (url.href === 'https://oauth2.googleapis.com/token') {
        const body = new URLSearchParams(await req.text())
        if (body.has('code')) assert.equal(body.get('redirect_uri'), callback)
        return Response.json({
          access_token: 'test',
          refresh_token: 'local',
          expires_in: 3600,
          scope: 'https://www.googleapis.com/auth/gmail.readonly',
        })
      }
      assert.equal(url.hostname, 'gmail.googleapis.com')
      if (url.pathname.endsWith('/profile')) return Response.json({ emailAddress })
      if (url.pathname.endsWith('/watch')) {
        assert.equal((await req.json()).topicName, 'projects/' + project + '/topics/gmail-relay')
        watched = true
        return Response.json({ expiration: String(Date.now() + 86400000) })
      }
      if (url.pathname.endsWith('/messages')) return Response.json({ messages: [] })
      throw Error('Unexpected Google request')
    },
  }),
)
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN || '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-background-networking', '--no-proxy-server'],
})
try {
  const page = await browser.newPage({ serviceWorkers: 'block' })
  page.setDefaultTimeout(8000)
  await page.route('**/*', async (route) => {
    const req = route.request()
    if (new URL(req.url()).origin !== origin) return route.abort()
    const response = await relay.dispatchFetch(req.url(), {
      method: req.method(),
      headers: await req.allHeaders(),
      body: req.postDataBuffer(),
    })
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    })
  })
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
    },
  })
  assert.equal((await relay.dispatchFetch('https://mail-relay.different.workers.dev/')).status, 403)
  await page.goto(origin)
  assert.equal(await page.textContent('#redirect-uri'), callback)
  await page.click('#unlock')
  await page.waitForSelector('#code')
  const code = await page.textContent('#code')
  const approval = await relay.dispatchFetch(origin + '/owner/approve', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + enrollment },
    body: JSON.stringify({ code }),
  })
  assert.equal(approval.status, 200)
  await page.getByText('Check approval', { exact: true }).click()
  await page.getByText('Sign in with passkey', { exact: true }).click()
  await page.waitForSelector('#app')
  const sid = (await page.context().cookies()).find((x) => x.name === '__Host-relay-sid')
  assert(sid?.secure && sid.httpOnly)
  const cookie = sid.name + '=' + sid.value
  const owner = async (path, data = {}) => {
    const response = await relay.dispatchFetch(origin + '/owner/' + path, {
      method: 'POST',
      headers: { cookie, origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    })
    assert.equal(response.status, 200, path)
    return response.json()
  }
  const shell = (await owner('setup-script')).script
  assert(shell.includes(origin + '/push/gmail') && shell.includes(callback))
  await owner('config', {
    project,
    client: '1234567-abcdefghi.apps.googleusercontent.com',
    secret: 'local-secret-123456789',
    push: 'yes',
  })
  const params = new URL((await owner('connect')).url).searchParams
  assert.equal(params.get('redirect_uri'), callback)
  const auth = await relay.dispatchFetch(callback + '?code=local&state=' + params.get('state'), {
    headers: { cookie },
    redirect: 'manual',
  })
  assert.equal(auth.headers.get('location'), origin + '/#connected')
  assert(watched)
  const push = async (audience) => {
    const jwt = await new SignJWT({
      email: 'relay-push@' + project + '.iam.gserviceaccount.com',
      email_verified: true,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'local' })
      .setIssuedAt()
      .setIssuer('https://accounts.google.com')
      .setSubject('local')
      .setAudience(audience)
      .setExpirationTime('30m')
      .sign(privateKey)
    const data = Buffer.from(JSON.stringify({ emailAddress, historyId: 2 })).toString('base64')
    const r = await relay.dispatchFetch(origin + '/push/gmail', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + jwt },
      body: JSON.stringify({
        subscription: 'projects/' + project + '/subscriptions/gmail-relay-push',
        message: { data, messageId: '1' },
      }),
    })
    return r.status
  }
  assert.equal(await push('https://relay.example.com/push/gmail'), 401)
  assert.equal(await push(origin + '/push/gmail'), 204)
  const exchange = await relay.dispatchFetch(origin + '/Microsoft-Server-ActiveSync', { method: 'OPTIONS' })
  assert(exchange.headers.get('MS-ASProtocolCommands')?.includes('Ping'))
  console.log(
    'PASS local workers.dev HTTPS origin, WebAuthn, Google redirect, watch, signed push and ActiveSync',
  )
} finally {
  await browser.close()
  await relay.dispose()
}
