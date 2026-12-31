import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { signedPush } from './google.mjs'
export async function authorize(origin, enroll) {
  assert.equal(new URL(origin).hostname, 'localhost')
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-background-networking', '--no-proxy-server'],
  })
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
    page.setDefaultTimeout(7000)
    const c = await page.context().newCDPSession(page)
    await c.send('WebAuthn.enable')
    await c.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        ctap2Version: 'ctap2_1',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    })
    page.on('pageerror', (e) => console.log(e.message))
    const post = (name, data = {}, headers = {}) =>
      fetch(origin + '/owner/' + name, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(data),
      })
    assert.equal((await post('issue', {}, { origin })).status, 401)
    assert.equal((await post('begin', {}, { origin: 'https://bad.example' })).status, 403)
    // Use a per-page clipboard stub, never the host clipboard.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async (v) => {
            if (window.blockCopy) throw Error('Local clipboard denied')
            window.copied = v
          },
        },
      })
    })
    let testRequests = 0
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/status') testRequests++
    })
    await page.goto(origin)
    await page.click('#unlock')
    await page.waitForFunction(
      () => document.querySelector('#code').textContent || document.querySelector('#notice').textContent,
    )
    if (!(await page.locator('#code').textContent())) throw Error(await page.locator('#notice').textContent())
    const code = await page.locator('#code').textContent()
    assert.match(code, /^[A-F0-9]{20}$/)
    const admin = { authorization: 'Bearer ' + enroll }
    assert.equal((await post('approve', { code })).status, 401)
    assert.equal((await post('approve', { code: '0'.repeat(20) }, admin)).status, 404)
    assert.equal((await post('approve', { code }, admin)).status, 200)
    assert.equal((await post('approve', { code }, admin)).status, 409)
    await page.getByText('Check approval', { exact: true }).click()
    await page.getByText('Sign in with passkey', { exact: true }).click()
    await page.waitForFunction(
      () => !document.querySelector('#app').hidden || document.querySelector('#notice').textContent,
    )
    if (await page.isHidden('#app')) throw Error(await page.locator('#notice').textContent())
    await page.waitForSelector('#choose')
    assert(await page.isHidden('#issue'))
    await page.click('#new-script')
    await page.waitForSelector('#review')
    assert.match(await page.textContent('#script'), /^bash -s -- --new mail-relay-[a-f0-9]{10} <</)
    await page.click('#back-config')
    await page.click('#existing')
    await page.fill('#project', 'mail-relay-local')
    assert(await page.isHidden('#review'))
    assert(await page.isHidden('#new-script'))
    await page.click('#show-script')
    await page.waitForSelector('#review')
    assert.match(await page.textContent('#script'), /^bash -s -- mail-relay-local <<'MAIL_RELAY_SETUP'/)
    await page.click('#script-work summary')
    assert((await page.textContent('#script-target')).includes('Resume existing project'))
    assert(!(await page.textContent('#script')).includes('billing projects link'))
    const script = await page.textContent('#script')
    assert(!script.includes('__RELAY_ORIGIN__'))
    assert(script.includes('https://relay.example.com/push/gmail'))
    assert(script.includes('https://relay.example.com/oauth/google/callback'))
    for (const width of [320, 390, 1250]) {
      await page.setViewportSize({ width, height: 844 })
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
      assert(overflow <= 1, 'Gmail console overflows at ' + width + ' px by ' + overflow)
    }
    await page.setViewportSize({ width: 390, height: 844 })
    await page.click('#setup-help summary')
    await page.click('#polling')
    await page.waitForSelector('#client-panel')
    assert.equal(
      await page.getAttribute('#auth-project', 'href'),
      'https://console.cloud.google.com/auth/overview?project=mail-relay-local',
    )
    await page.click('#copy-uri')
    const redirect = await page.evaluate(() => window.copied)
    assert.equal(redirect, 'https://relay.example.com/oauth/google/callback')
    const web = {
      project_id: 'mail-relay-local',
      redirect_uris: [redirect],
      client_id: '1234567-abcdefghi.apps.googleusercontent.com',
      client_secret: 'local-secret-123456789',
    }
    for (const patch of [{ project_id: 'wrong' }, { redirect_uris: [redirect + '/'] }, {}]) {
      await page.setInputFiles('#client-file', {
        name: 'client.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify({ web: { ...web, ...patch } })),
      })
      await page.waitForSelector('#client-status')
      assert.equal(await page.inputValue('#secret'), Object.keys(patch).length ? '' : web.client_secret)
    }
    assert.equal(await page.inputValue('#client'), web.client_id)
    console.log('PASS project-specific Google setup, redirect copy and checked web client import')
    await page.click('#back-config')
    await page.selectOption('#audience', 'personal')
    await page.click('#new-script')
    assert.equal(await page.inputValue('#secret'), '')
    assert(await page.isHidden('#new-script'))
    assert(await page.isVisible('#copy-uri'))
    await page.setInputFiles('#client-file', {
      name: 'personal.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ web })),
    })
    await page.waitForSelector('#review')
    assert.equal(await page.inputValue('#project'), web.project_id)
    assert.equal(await page.inputValue('#secret'), web.client_secret)
    assert.match(await page.textContent('#script'), /^bash -s -- mail-relay-local <</)
    assert(await page.isHidden('#auth-project'))
    console.log('PASS personal OAuth client import resumes its existing project')
    const relaySetup = /probe='([\w-]{43})'/.exec(await page.textContent('#script'))[1]
    assert.equal(await signedPush(origin, web.project_id, { relaySetup }), 204)
    await page.click('#check-project')
    await page.waitForSelector('#save-google')
    assert(await page.isHidden('#personal-client'))
    assert.equal(await page.inputValue('#secret'), web.client_secret)
    await page.click('#save-google')
    await page.waitForSelector('#connect')
    assert.equal(await page.inputValue('#secret'), '')
    console.log('PASS setup script, Gmail configuration and responsive console')
    assert.equal(testRequests, 0)
    assert(await page.isHidden('#issue'))
    const headers = {
      origin,
      cookie: (await page.context().cookies()).map((x) => x.name + '=' + x.value).join('; '),
    }
    for (const endpoint of [
      'pilot',
      'reload',
      'scroll',
      'disable-read-sync',
      'unread-window',
      'label-names',
      'export-unread',
      'capture-unread',
    ])
      assert.equal((await post(endpoint, {}, headers)).status, 404)
    for (const url of ['/api/status', '/api/deliver', '/api/cancel'])
      assert.equal((await fetch(origin + url, { headers })).status, 404)
    assert.equal((await post('issue', { label: 'Old device', box: 'demo' }, headers)).status, 400)
    assert.equal(await page.locator('#experiments').count(), 0)
    return { headers }
  } finally {
    await browser.close()
  }
}
