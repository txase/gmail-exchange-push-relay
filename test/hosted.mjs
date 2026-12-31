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
import { A, P, F } from '../src/mail.ts'
import { encode, decode, sub, get, wbxml } from '../src/codec.ts'
import { deployment, productionOrigin } from '../scripts/deployment.mjs'

const config = deployment(JSON.parse(readFileSync('wrangler.jsonc')), 'test-account', null, 'a'.repeat(32))
const origin = productionOrigin(config)
const callback = origin + '/oauth/google/callback'
const project = 'mail-relay-test'
const emailAddress = 'one@example.org'
const key = () => randomBytes(32).toString('base64url')
const enrollment = key(),
  invite = key()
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
let watched = false,
  inboxStatus = 200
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
    // This test compresses enrollment, setup, multiple outages and
    // recovery into one minute, including independent status probes.
    ratelimits: { AUTH_LIMIT: { ...config.ratelimits[0], simple: { limit: 120, period: 60 } } },
    bindings: {
      FIRST_OWNER: Date.now() + 1800000 + '.' + createHash('sha256').update(invite).digest('hex'),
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
          scope: 'https://www.googleapis.com/auth/gmail.modify',
        })
      }
      assert.equal(url.hostname, 'gmail.googleapis.com')
      if (url.pathname.endsWith('/history')) return Response.json({ history: [] })
      if (url.pathname.endsWith('/labels')) return Response.json({ labels: [] })
      if (url.pathname.endsWith('/profile')) return Response.json({ emailAddress })
      if (url.pathname.endsWith('/watch')) {
        assert.equal((await req.json()).topicName, 'projects/' + project + '/topics/gmail-relay')
        watched = true
        return Response.json({ expiration: String(Date.now() + 86400000) })
      }
      if (url.pathname.endsWith('/messages')) return Response.json({ messages: [] }, { status: inboxStatus })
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
  let overrideHealth
  let retries = 0
  await page.route('**/*', async (route) => {
    const req = route.request()
    assert(!req.url().includes(invite))
    if (new URL(req.url()).origin !== origin) return route.abort()
    if (req.url() === origin + '/owner/resync') retries++
    if (overrideHealth && req.url() === origin + '/owner/health')
      return route.fulfill({ json: overrideHealth })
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
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(origin + '/#setup=' + key())
  await page.waitForSelector('#setup-warning')
  assert(await page.isHidden('#pending'))
  assert.equal(page.url(), origin + '/')
  await page.goto('about:blank')
  await page.goto(origin + '/#setup=' + invite)
  await page.waitForFunction(() =>
    document.querySelector('#intro').textContent.includes('Create a passkey on this device'),
  )
  assert(await page.isHidden('#setup-warning'))
  await page.getByText('Create passkey', { exact: true }).click()
  await page.waitForFunction(() => document.querySelector('#unlock').textContent === 'Sign in with passkey')
  assert.equal(page.url(), origin + '/')
  const replay = await relay.dispatchFetch(origin + '/owner/approve', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + enrollment },
    body: JSON.stringify({ code: 'F'.repeat(20) }),
  })
  assert.equal(replay.status, 409)
  await page.getByText('Sign in with passkey', { exact: true }).click()
  await page.waitForSelector('#app')
  assert.equal(
    (
      await relay.dispatchFetch(origin + '/owner/project-status', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: '{}',
      })
    ).status,
    401,
  )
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
  const push = async (audience, body = { emailAddress, historyId: 2 }, sender = project) => {
    const jwt = await new SignJWT({
      email: 'relay-push@' + sender + '.iam.gserviceaccount.com',
      email_verified: true,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'local' })
      .setIssuedAt()
      .setIssuer('https://accounts.google.com')
      .setSubject('local')
      .setAudience(audience)
      .setExpirationTime('30m')
      .sign(privateKey)
    const data = Buffer.from(JSON.stringify(body)).toString('base64')
    const r = await relay.dispatchFetch(origin + '/push/gmail', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + jwt },
      body: JSON.stringify({
        subscription: 'projects/' + sender + '/subscriptions/gmail-relay-push',
        message: { data, messageId: '1' },
      }),
    })
    return r.status
  }
  const endpoint = origin + '/push/gmail'
  await page.click('#existing')
  await page.fill('#project', project)
  await page.click('#show-script')
  await page.waitForSelector('#review')
  const shell = await page.textContent('#script')
  assert(shell.includes(endpoint) && shell.includes(callback))
  const probe = { relaySetup: /probe='([\w-]{43})'/.exec(shell)[1] }
  assert.equal(await push('https://other.example.org', probe), 401)
  assert.equal(await push(endpoint, probe, 'other-project'), 204)
  assert.equal(await push(endpoint, { relaySetup: key() }), 204)
  assert(!(await owner('project-status')).verified)
  assert(await page.isHidden('#google-form'))
  const web = {
    project_id: project,
    redirect_uris: [callback],
    client_id: '1234567-abcdefghi.apps.googleusercontent.com',
    client_secret: 'local-secret-123456789',
  }
  const early = await relay.dispatchFetch(origin + '/owner/config', {
    method: 'POST',
    headers: { cookie, origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ project, client: web.client_id, secret: web.client_secret, push: 'yes' }),
  })
  assert.equal(early.status, 409)
  await page.reload()
  await page.waitForSelector('#review')
  assert.match(await page.textContent('#script-target'), /mail-relay-test/)
  assert.equal(await page.textContent('#script'), shell)
  assert.equal(await push(endpoint, probe), 204)
  // No manual acknowledgement. A status refresh should advance the guide on its own.
  await page.waitForSelector('#google-form', { timeout: 13000 })
  await page.reload()
  await page.waitForSelector('#google-form')
  assert.match(await page.textContent('#project-result'), /Signed test event received/)
  await page.setInputFiles('#client-file', {
    name: 'client.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ web })),
  })
  await page.waitForSelector('#client-status')
  await page.click('#save-google')
  await page.waitForSelector('#connect')
  assert.equal(await page.inputValue('#secret'), '')
  assert.equal((await owner('list')).push, true)
  const params = new URL((await owner('connect')).url).searchParams
  assert.equal(params.get('redirect_uri'), callback)
  assert.equal(params.get('scope'), 'https://www.googleapis.com/auth/gmail.modify')
  const auth = await relay.dispatchFetch(callback + '?code=local&state=' + params.get('state'), {
    headers: { cookie },
    redirect: 'manual',
  })
  assert.equal(auth.headers.get('location'), origin + '/#connected')
  assert(watched)
  await page.goto(origin + '/')
  await page.waitForSelector('#device')
  await page.getByText('✓ Gmail connected · Watch active', { exact: true }).waitFor()
  await page.fill('#device', 'Mail on iPhone')
  await page.click('#issue button')
  await page.waitForSelector('#password')
  const user = await page.textContent('#user'),
    password = await page.textContent('#password')
  const box = (await owner('list')).accounts[0].id
  const check = () => owner('device-status', { box, user })
  assert.equal((await check()).paired, false)
  const mismatch = await relay.dispatchFetch(origin + '/owner/device-status', {
    method: 'POST',
    headers: { cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ box: 'wrong-mailbox', user }),
  })
  assert.equal(mismatch.status, 404)
  const eas = (request) =>
    relay.dispatchFetch(
      origin + '/Microsoft-Server-ActiveSync?DeviceId=TEST1&User=' + user + '&Cmd=' + request.name,
      {
        method: 'POST',
        headers: {
          'Content-Type': wbxml,
          authorization: 'Basic ' + Buffer.from(user + ':' + password).toString('base64'),
        },
        body: encode(request),
      },
    )
  const folders = await eas(F('FolderSync', F('SyncKey', 0)))
  assert.equal(folders.status, 200)
  assert.equal(get(decode(new Uint8Array(await folders.arrayBuffer())), 'Status'), '1')
  let syncKey = '0'
  for (let i = 0; i < 2; i++) {
    const r = await eas(
      A(
        'Sync',
        A(
          'Collections',
          A('Collection', A('SyncKey', syncKey), A('CollectionId', '2'), i ? A('GetChanges', 1) : undefined),
        ),
      ),
    )
    assert.equal(r.status, 200)
    syncKey = get(
      sub(sub(decode(new Uint8Array(await r.arrayBuffer())), 'Collections'), 'Collection'),
      'SyncKey',
    )
  }
  const paired = await check()
  assert(paired.paired && paired.synced && !paired.listening && !paired.notified)
  const ping = eas(
    P('Ping', P('HeartbeatInterval', 120), P('Folders', P('Folder', P('Id', '2'), P('Class', 'Email')))),
  )
  for (let i = 0; i < 15 && !(await check()).listening; i++)
    await new Promise((resolve) => setTimeout(resolve, 100))
  assert((await check()).listening)
  await page.click('#check-now')
  await page.waitForFunction(() =>
    document.querySelector('#check-result').textContent.includes('Waiting for Gmail'),
  )
  await page.click('#close')
  await page.waitForFunction(() => !document.querySelector('#password').textContent)
  await page.reload()
  await page.waitForSelector('#check-device')
  assert(await page.isHidden('#devices'))
  assert.equal(await page.textContent('#checking-mailbox'), emailAddress)
  assert.equal(await page.textContent('#password'), '')
  assert.match(await page.textContent('#step-count'), /Step 5 of 5/)
  assert.equal(await push('https://relay.example.com/push/gmail'), 401)
  assert.equal(await push(origin + '/push/gmail'), 204)
  assert((await check()).notified)
  assert.equal(get(decode(new Uint8Array(await (await ping).arrayBuffer())), 'Status'), '2')
  const syncAgain = await eas(
    A(
      'Sync',
      A('Collections', A('Collection', A('SyncKey', syncKey), A('CollectionId', '2'), A('GetChanges', 1))),
    ),
  )
  assert.equal(syncAgain.status, 200)
  const nextPing = eas(
    P('Ping', P('HeartbeatInterval', 120), P('Folders', P('Folder', P('Id', '2'), P('Class', 'Email')))),
  )
  // The local server closes outstanding Pings on teardown. Surface an
  // earlier failed assertion without an unrelated unhandled rejection.
  void nextPing.catch(() => {})
  for (let i = 0; i < 20 && !(await check()).listening; i++)
    await new Promise((resolve) => setTimeout(resolve, 100))
  assert((await check()).listening)
  await page.click('#check-now')
  await page.waitForFunction(() => document.querySelector('#finish-setup').textContent === 'Done')
  await page.click('#finish-setup')
  await page.waitForSelector('#overview')
  assert(await page.isHidden('#journey'))
  assert.equal(await page.locator('.trial,#experiments,input[type=checkbox]').count(), 0)
  assert(await page.isVisible('.mail-account'))
  assert.equal(await page.locator('.mail-account .group').count(), 2)
  await page.getByText('Activity', { exact: true }).click()
  await page.getByText('Recent activity', { exact: true }).click()
  assert(await page.isVisible('.activity button'))
  await page.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (value) => {
          window.report = value
        },
      },
    }),
  )
  await page.click('.activity button')
  const report = await page.evaluate(() => window.report)
  assert(report.startsWith('Mail Relay · Recent activity'))
  assert(![user, password, emailAddress, 'Mail on iPhone'].some((value) => report.includes(value)))
  await page.getByText('Manage account', { exact: true }).click()
  assert.deepEqual(await page.locator('.mail-account .mail-actions button').allTextContents(), ['Disconnect'])
  assert(await page.isHidden('.remedy'))
  assert(await page.isHidden('.status-copy'))
  assert(await page.isHidden('.troubleshooting'))
  assert.equal(await page.locator('#devices button').count(), 1)
  assert.match(await page.textContent('#subtitle'), /syncs automatically/)
  await page.click('#setup')
  assert(await page.isHidden('#login-values'))
  assert.equal(await page.textContent('#server'), new URL(origin).hostname)
  await page.click('#close')
  assert(await page.isVisible('#devices'))
  await page.reload()
  await page.waitForSelector('#overview')
  assert(await page.isHidden('#journey'))
  assert(await page.isHidden('#check-device'))
  for (const width of [320, 390, 1250]) {
    await page.setViewportSize({ width, height: 844 })
    assert(
      await page
        .locator('#access')
        .evaluate((panel) => parseFloat(getComputedStyle(panel).paddingLeft) >= 16),
    )
    assert(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth <= 1))
  }
  const baseline = await owner('health', { box })
  const show = async (fields) => {
    overrideHealth = fields && { ...baseline, ...fields }
    await page.reload()
    await page.waitForSelector('#overview')
  }
  const remedy = page.locator('.remedy button')
  const warning = page.locator('.status-copy')
  await page.setViewportSize({ width: 390, height: 844 })
  await show({ needsAuthorization: true, failed: true })
  assert.deepEqual(await remedy.allTextContents(), ['Reconnect Gmail'])
  assert.match(await warning.textContent(), /device logins stay the same/)
  assert(await page.getByRole('button', { name: 'Revoke' }).isVisible())
  await show({ search: { retryAt: Date.now() + 90000, units: 3000 } })
  assert.match(await warning.textContent(), /Search is paused.*after/)
  assert.equal(await remedy.count(), 0)
  await show({ devices: baseline.devices.map((d) => ({ ...d, listening: false })) })
  await page.getByText('View troubleshooting steps').click()
  assert(await page.isVisible('.troubleshooting ol'))
  assert(await page.getByRole('button', { name: 'Check push', exact: true }).isVisible())
  assert.equal(await remedy.count(), 0)
  const nextCheck = Date.now() + 900000,
    retryWatchAt = Date.now() + 3600000
  await show({ watchIssue: 'failed', retryWatchAt })
  assert.match(await warning.textContent(), /still active/)
  assert.equal(await remedy.count(), 0)
  await show({ expires: 0, watchIssue: 'quota', nextCheck, retryWatchAt })
  assert.match(await warning.textContent(), /limiting requests/)
  assert.equal(await remedy.count(), 0)
  await show({ expires: 0, watchIssue: 'failed', nextCheck, retryWatchAt })
  assert.deepEqual(await remedy.allTextContents(), ['Retry now'])
  assert.match(await warning.textContent(), /every 15 minutes.*Next Inbox check.*Automatic push retry/)
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
  assert.equal(retries, 0)
  // Cause an actual failed Inbox check through signed push, then let
  // an owner retry encounter a rate limit. Refresh must not retry Gmail.
  inboxStatus = 503
  assert.equal(await push(endpoint, { emailAddress, historyId: 3 }), 503)
  await show()
  assert.match(await warning.textContent(), /retry automatically.*Next scheduled check/)
  await page.click('#refresh')
  await page.waitForSelector('#refresh:enabled')
  assert.deepEqual(await remedy.allTextContents(), ['Retry now'])
  assert.equal(retries, 0)
  inboxStatus = 429
  await remedy.click()
  await page.waitForFunction(() =>
    document.querySelector('.status-copy').textContent.includes('limiting requests'),
  )
  assert.equal(retries, 1)
  assert.equal(await remedy.count(), 0)
  inboxStatus = 200
  assert.equal(await push(endpoint, { emailAddress, historyId: 3 }), 204)
  inboxStatus = 503
  assert.equal(await push(endpoint, { emailAddress, historyId: 4 }), 503)
  await show()
  inboxStatus = 200
  await remedy.click()
  await page.waitForFunction(() => document.querySelector('#notice').textContent.includes('Push is active'))
  assert.equal(retries, 2)
  assert.equal(await remedy.count(), 0)
  assert.equal((await owner('health', { box })).failed, false)
  await nextPing
  console.log(
    'PASS recovery actions for idle, expired, limited and unavailable accounts, retry failure and success',
  )
  page.once('dialog', (dialog) => dialog.accept())
  await page.getByRole('button', { name: 'Revoke', exact: true }).click()
  await page.waitForSelector('#issue', { state: 'visible' })
  assert.equal((await owner('list')).devices.length, 0)
  assert.deepEqual(errors, [])
  const exchange = await relay.dispatchFetch(origin + '/Microsoft-Server-ActiveSync', { method: 'OPTIONS' })
  assert(exchange.headers.get('MS-ASProtocolCommands')?.includes('Ping'))
  console.log(
    'PASS local workers.dev HTTPS origin, WebAuthn, Google redirect, watch, signed push and ActiveSync',
  )
} finally {
  await browser.close()
  await relay.dispose()
}
