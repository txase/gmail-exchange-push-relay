import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { encode, decode, sub, get, wbxml } from '../src/codec.ts'
import { signedPush } from './google.mjs'
import { scrolling } from './scroll.mjs'
import { A, P } from '../src/mail.ts'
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
    await page.click('#experiments > summary')
    await page.waitForSelector('#scroll-setup')
    assert.equal(testRequests, 1)
    assert.equal(await page.inputValue('#box'), 'demo')
    console.log('PASS demo requests and test login stay out of Gmail setup until explicitly opened')
    await page.fill('#device', 'iPhone')
    await page.click('#issue button')
    await page.waitForSelector('#password')
    const headers = {
      origin,
      cookie: (await page.context().cookies()).map((x) => x.name + '=' + x.value).join('; '),
    }
    const user = await page.textContent('#user'),
      password = await page.textContent('#password')
    assert.match(user, /^[acdefhjkmnprtwxy]{8}$/)
    assert.match(password, /^[ACDEFHJKMNPRTUVWXYadefhjmnrt347@#%&*+=?]{16}$/)
    for (const category of [/[A-Z]/, /[a-z]/, /[0-9]/, /[^a-zA-Z0-9]/]) assert(category.test(password))
    assert.equal(await page.locator('#password span').count(), 4)
    for (const width of [320, 390, 1250]) {
      await page.setViewportSize({ width, height: 844 })
      assert(
        await page.evaluate(() => {
          const dialog = document.querySelector('#instructions')
          const code = document.querySelector('#password')
          const parts = Array.from(code.children)
          return (
            dialog.scrollWidth <= dialog.clientWidth + 1 &&
            code.offsetWidth <= code.parentElement.clientWidth &&
            parts.every((x) => x.textContent.length === 4 && x.offsetTop === parts[0].offsetTop)
          )
        }),
        'Credential layout at ' + width + 'px',
      )
    }
    await page.setViewportSize({ width: 390, height: 844 })
    await page.click('#copy-user')
    assert((await page.evaluate(() => window.copied)) === user)
    await page.click('#copy')
    assert((await page.evaluate(() => window.copied)) === password)
    await page.click('#close')
    await page.waitForFunction(() => !document.querySelector('#password').textContent)
    assert.equal(
      (await post('issue', { label: 'x', box: 'demo' }, { ...headers, origin: 'https://evil.example' }))
        .status,
      403,
    )
    assert((await page.textContent('#devices')).includes(user))
    assert.equal(await page.textContent('#user'), '')
    console.log('PASS phone setup format, password groups, copy controls and credential dismissal')
    const data = await (await post('list', {}, headers)).json()
    assert.equal(data.devices.length, 1)
    assert(!JSON.stringify(data).includes(password))
    const login = async (u, p, device, cmd, body, account = u) =>
      fetch(origin + '/Microsoft-Server-ActiveSync?DeviceId=' + device + '&User=' + account + '&Cmd=' + cmd, {
        method: 'POST',
        headers: {
          'Content-Type': wbxml,
          authorization: 'Basic ' + Buffer.from(u + ':' + p).toString('base64'),
        },
        body,
        signal: AbortSignal.timeout(7000),
      })
    const check = (u, p, id = 'RELAYTEST01', name = u) => login(u, p, id, 'Sync', undefined, name)
    assert.equal((await check('demo', 'old')).status, 401)
    assert.equal((await check(user, password + 'x')).status, 401)
    assert.equal((await check(user, password, 'RELAYTEST01', 'another')).status, 401)
    const alt = await (await post('issue', { label: 'Second', box: 'demo' }, headers)).json()
    let key = '0'
    for (let i = 0; i < 2; i++) {
      const r = await login(
        alt.user,
        alt.password,
        'Other',
        'Sync',
        encode(
          A(
            'Sync',
            A(
              'Collections',
              A('Collection', A('SyncKey', key), A('CollectionId', '2'), i ? A('GetChanges', 1) : undefined),
            ),
          ),
        ),
      )
      assert.equal(r.status, 200)
      key = get(
        sub(sub(decode(new Uint8Array(await r.arrayBuffer())), 'Collections'), 'Collection'),
        'SyncKey',
      )
    }
    assert.equal((await check(alt.user, alt.password, 'Wrong')).status, 401)
    await scrolling({ origin, page, post, headers, login, user, password, alt })
    const waiting = login(
      alt.user,
      alt.password,
      'Other',
      'Ping',
      encode(
        P('Ping', P('HeartbeatInterval', 120), P('Folders', P('Folder', P('Id', '2'), P('Class', 'Email')))),
      ),
    )
    for (let i = 0; i < 40; i++) {
      const s = await (await fetch(origin + '/api/status', { headers })).json()
      if (s.listeners.length) break
      await new Promise((r) => setTimeout(r, 40))
    }
    assert.equal((await post('revoke', { user: alt.user }, headers)).status, 200)
    assert.equal((await waiting).status, 503)
    assert.equal((await check(alt.user, alt.password, 'Other')).status, 401)
    console.log('PASS passkey pairing, sign-in, origin, mailbox and device binding, revocation during Ping')
    assert.equal((await post('reload', { user }, headers)).status, 400)
    await page.click('#experiments > summary')
    const real = { id: 'gmail-local', email: 'long-test-address-for-mobile-layout@example.org' }
    const device = { user: 'abcdwxyz', label: 'Test iPhone', box: real.id, state: 'Connected' }
    await page.route('**/owner/list', (route) =>
      route.fulfill({
        json: { ...data, accounts: [...data.accounts, real], devices: [...data.devices, device] },
      }),
    )
    const now = Date.now()
    await page.route('**/owner/health', (route) =>
      route.fulfill({
        json: {
          expires: now + 3600000,
          last: now,
          count: 12,
          unread: 2,
          timings: [0, 1].map((i) => ({
            received: now + i * 100,
            queued: now + 20 + i * 100,
            started: now + 20 + i * 700,
            first: now + 720 + i * 700,
            last: now + 1500 + i * 700,
            pages: 2,
            sameId: false,
            sameTerms: true,
            sameFolder: true,
            maxWait: i * 600,
            errors: 0,
            units: 51,
            priorUnits: i * 51,
            marker: 'private-marker',
          })),
          search: {
            when: now,
            units: 111,
            pages: 1,
            returned: 4,
            total: 4,
            older: 2,
            synced: 1,
            previews: 4,
            reused: 1,
            threads: 1,
            fetched: 1,
            repeat: 0,
            existing: 0,
            schema: 0,
            headers: 0,
            mime: 1,
            text: 0,
            limited: 0,
            files: 0,
            metadata: 0,
            full: 0,
            raw: 1,
            hits: 0,
            failed: 0,
            blocked: 0,
          },
          unreadTotal: 30,
          backup: { capturedAt: new Date(now).toISOString(), count: 30 },
          notified: now,
          lastFetch: now,
          lastSync: now,
          listening: 1,
          heartbeat: 120,
          delivery: [
            {
              time: now,
              action: 'Inbox',
              note: 'Sync reply · 1 added · 1 unread · Newest age 3s · Mail returned key after 2s',
              awaiting: 'private-key',
            },
            { time: now - 1000, action: 'Ping', note: 'Inbox change signaled' },
          ],
          events: [
            {
              time: now,
              action: 'Sync',
              note: '2 changes returned · more available',
              device: 'private-device',
              subject: 'hidden-text',
            },
            {
              time: now - 1,
              action: 'Find',
              note: 'Inbox · 1–4 of 4',
              find: { units: 51, baseline: 90, reused: 1, threads: 1, fallbacks: 0 },
            },
            ...Array.from({ length: 44 }, (_, i) => ({
              time: now - i - 1,
              action: 'Ping',
              note: i === 0 ? 'Label #ABCDEF12 · Gmail checked · 1 removed' : 'Heartbeat complete',
            })),
            ...['Change star', 'Move to Trash', 'Move to label', 'Archive'].map((action, i) => ({
              time: now - 100 - i,
              action: 'Preview',
              note: action + ' · blocked',
            })),
          ],
        },
      }),
    )
    let reloaded
    await page.route('**/owner/reload', (route) => {
      reloaded = route.request().postDataJSON()
      return route.fulfill({ json: { ok: true } })
    })
    await page.click('#refresh')
    await page.locator('#accounts').getByText('Listening', { exact: true }).waitFor()
    assert(await page.isHidden('#accounts .counts'))
    assert(await page.isHidden('#accounts .read-mode'))
    for (const group of ['preferences', 'diagnostics', 'manage'])
      await page.click('#accounts .' + group + ' > summary')
    assert.equal(await page.inputValue('#box'), real.id)
    assert.match(await page.textContent('#accounts'), /Watch active/)
    assert.match(await page.textContent('#accounts'), /2 unread out of 12 synced/)
    assert.match(await page.textContent('#accounts'), /30 unread in Gmail Inbox/)
    assert.match(await page.textContent('#accounts .counts'), /Search quota · .*~111 Gmail units/)
    await page.getByText('Include older unread', { exact: true }).waitFor()
    await page.getByText('Enable two-way sync', { exact: true }).waitFor()
    assert.match(
      await page.locator('.read-mode a').getAttribute('href'),
      /auth\/scopes\?project=mail-relay-local/,
    )
    let requested
    await page.route('**/owner/connect', (route) => {
      requested = route.request().postDataJSON()
      return route.fulfill({ status: 400, json: { error: 'Local test only' } })
    })
    page.once('dialog', (dialog) => dialog.accept())
    await page.getByText('Enable two-way sync', { exact: true }).click()
    await page.waitForFunction(() =>
      document.querySelector('#notice').textContent.includes('Local test only'),
    )
    assert.deepEqual(requested, { box: real.id, mode: 'read-sync' })
    await page.route('**/owner/export-unread', (route) =>
      route.fulfill({ json: { capturedAt: new Date(now).toISOString(), messageIds: ['test-id'] } }),
    )
    const download = page.waitForEvent('download')
    await page.getByText('Download unread list', { exact: true }).click()
    const result = await download
    assert.match(result.suggestedFilename(), /^unread-inbox-.*\.json$/)
    const { readFile } = await import('node:fs/promises')
    assert.deepEqual(JSON.parse(await readFile(await result.path(), 'utf8')).messageIds, ['test-id'])
    const timing = page.locator('#accounts .find-timing')
    await timing.locator('summary').click()
    assert.match(await timing.innerText(), /Queued 600 ms/)
    assert.match(await timing.innerText(), /Terms same · Folder same · Search ID changed/)
    await page.getByRole('button', { name: 'Copy search report' }).click()
    await page.waitForFunction(() => window.copied.startsWith('Search quota'))
    const searchOnly = await page.evaluate(() => window.copied)
    assert.match(searchOnly, /Search timing · Oldest first/)
    assert.match(searchOnly, /~51 units already in use/)
    assert.doesNotMatch(searchOnly, /private-marker|undefined|Recent activity|Sync ·|Draft sync|Sending ·/)
    await page.locator('#accounts details.activity > summary').first().click()
    await page.locator('#accounts').getByText('2 changes returned', { exact: false }).waitFor()
    const activity = page.locator('#accounts details.activity')
    const privateLabel = 'Household/<img src=x>/Receipts'
    let namesRequested
    await page.route('**/owner/label-names', (route) => {
      namesRequested = route.request().postDataJSON()
      return route.fulfill({ json: { 'Label #ABCDEF12': privateLabel } })
    })
    assert(!(await activity.innerText()).includes(privateLabel))
    assert(!namesRequested)
    await activity.getByRole('button', { name: 'Show label names' }).click()
    await activity.getByText(privateLabel, { exact: false }).waitFor()
    assert.equal(await activity.locator('img').count(), 0)
    assert.deepEqual(namesRequested, { box: real.id })
    const copyActivity = activity.getByRole('button', { name: 'Copy recent activity' })
    await copyActivity.click()
    await page.waitForFunction(() => window.copied.startsWith('Mail Relay · Recent activity'))
    const report = await page.evaluate(() => window.copied)
    const lines = report.split('\n')
    const search = lines.splice(1, 7).join('\n')
    assert.equal(search, searchOnly)
    assert.match(search, /~111 Gmail units/)
    assert.match(search, /1 already synced/)
    assert.match(search, /1 MIME/)
    assert.match(search, /0 full · 1 raw/)
    assert.doesNotMatch(search, /undefined/)
    assert.equal(lines.length, 51)
    assert(!report.includes(privateLabel))
    assert(report.includes('Label #ABCDEF12 · Gmail checked · 1 removed'))
    assert(
      report.includes('~51 Gmail units so far · 90 without reuse or grouping · 1 cached · 1 thread read'),
    )
    assert(lines[1].endsWith(' · Sync · 2 changes returned · more available'))
    assert(lines[50].endsWith(' · Preview · Archive · blocked'))
    assert(lines[49].endsWith(' · Preview · Move to label · blocked'))
    assert(lines[48].endsWith(' · Preview · Move to Trash · blocked'))
    assert(lines[47].endsWith(' · Preview · Change star · blocked'))
    for (const secret of [
      device.user,
      device.label,
      real.id,
      real.email,
      'private-device',
      'hidden-text',
      password,
    ])
      assert(!report.includes(secret))
    assert.equal(await activity.locator('.log .item').count(), 50)
    await activity.getByRole('button', { name: 'Hide label names' }).click()
    assert(!(await activity.innerText()).includes(privateLabel))
    await page.evaluate(() => {
      window.blockCopy = true
    })
    await copyActivity.click()
    const manual = activity.locator('textarea')
    await manual.waitFor()
    assert.equal(await manual.inputValue(), report)
    assert(
      await manual.evaluate(
        (el) => el.readOnly && el.selectionStart === 0 && el.selectionEnd === el.value.length,
      ),
    )
    await page.evaluate(() => {
      window.blockCopy = false
    })
    const timeline = page.locator('#accounts details.delivery')
    await timeline.locator('summary').click()
    await timeline.getByRole('button', { name: 'Copy delivery history' }).click()
    await page.waitForFunction(() => window.copied.startsWith('Mail Relay · Inbox delivery'))
    const history = await page.evaluate(() => window.copied)
    assert(history.includes('1 unread · Newest age 3s · Mail returned key after 2s'))
    assert(!history.includes('private-key') && !history.includes(real.email) && !history.includes('Label #'))
    assert(!report.includes('returned key'))
    assert.equal(await timeline.locator('.log .item').count(), 2)
    console.log('PASS Inbox delivery panel and private copy independent of the 50-entry log')
    for (const width of [320, 390, 1250]) {
      await page.setViewportSize({ width, height: 844 })
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
      assert(overflow <= 1, 'Gmail status overflows at ' + width + ' px by ' + overflow)
    }
    const reload = page.getByText('Reload Inbox', { exact: true })
    assert.equal(await reload.count(), 1)
    page.once('dialog', (dialog) => dialog.accept())
    await reload.click()
    await page.waitForFunction(() =>
      document.querySelector('#notice').textContent.includes('Reload requested'),
    )
    assert.deepEqual(reloaded, { user: device.user })
    let setting
    await page.route('**/owner/pilot', (route) => {
      setting = route.request().postDataJSON()
      if (setting.mode === 'push')
        return route.fulfill({ json: { pilot: { inboxPushOnly: setting.inboxPushOnly } } })
      return route.fulfill({ json: { ok: true } })
    })
    await page.getByText('Start folder preview', { exact: true }).waitFor()
    assert(await page.isHidden('.trial .perms'))
    assert(await page.isHidden('.trial .push-mode'))
    page.once('dialog', (dialog) => dialog.accept())
    await page.getByText('Start folder preview', { exact: true }).click()
    await page.waitForFunction(() =>
      document.querySelector('#notice').textContent.includes('Trial settings saved'),
    )
    assert.deepEqual(setting, {
      box: real.id,
      user: device.user,
      mode: 'trial',
      limit: 12,
      organize: false,
      drafts: false,
      send: 'off',
    })
    await page.route('**/owner/health', (route) =>
      route.fulfill({
        json: {
          count: 12,
          twoWay: true,
          unread: 3,
          unreadTotal: 3,
          events: [],
          paging: { filter: 2, depth: 48, count: 48, grants: 1, unread: 3, more: true, lastGrant: now },
          pilot: {
            user: device.user,
            folders: 12,
            count: 50,
            ready: true,
            organize: false,
            drafts: false,
            send: 'off',
            limit: 50,
          },
        },
      }),
    )
    await page.click('#refresh')
    await page.getByText('Apply trial settings', { exact: true }).waitFor()
    assert(await page.isVisible('.trial .perms'))
    assert.match(
      await page.textContent('#accounts'),
      /Inbox paging · 3 Days · Window 48 of 500 · 1 page added/,
    )
    assert.equal(await page.locator('.trial .outgoing option[value=on]').count(), 0)
    await page.setViewportSize({ width: 320, height: 844 })
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
    const pushOnly = page.getByRole('button', { name: 'Use Inbox-only push' })
    const pushAll = page.getByRole('button', { name: 'Push all watched folders' })
    await pushOnly.click()
    await pushAll.waitFor()
    assert.deepEqual(setting, { box: real.id, user: device.user, mode: 'push', inboxPushOnly: true })
    assert.equal(await page.textContent('.trial .push-status'), 'Push · Inbox only')
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
    await pushAll.click()
    await pushOnly.waitFor()
    assert.deepEqual(setting, { box: real.id, user: device.user, mode: 'push', inboxPushOnly: false })
    assert.equal(await page.textContent('.trial .push-status'), 'Push · All watched folders')
    assert.match(await page.textContent('.trial .push-help'), /appear read in Sent/)
    console.log('PASS mobile push switch independent of trial permissions at 320px')
    await activity.getByText('No recent activity.').waitFor()
    assert(await copyActivity.isDisabled())
    assert(await manual.isHidden())
    assert(await page.locator('.draft-status').isHidden())
    assert.equal(await page.locator('.trial .match-drafts, .trial .edit-action').count(), 0)
    assert.match(await page.locator('.trial').innerText(), /Body edits sync automatically/)
    await page.route('**/owner/health', (route) =>
      route.fulfill({
        json: {
          count: 12,
          twoWay: true,
          unread: 2,
          unreadTotal: 2,
          events: [{ time: now, action: 'Sync', note: 'Drafts · no changes' }],
          pilot: {
            user: device.user,
            folders: 12,
            count: 50,
            ready: true,
            organize: true,
            drafts: true,
            send: 'off',
            limit: 12,
            draftStatus: { version: '14.1', folderVersion: '14.1', folderAt: now },
          },
        },
      }),
    )
    await page.click('#refresh')
    await page.locator('.draft-status').waitFor()
    const summary = await page.locator('.draft-status').innerText()
    assert.match(summary, /Draft sync · ActiveSync 14.1 .*Drafts requested.*No save request seen/)
    await copyActivity.click()
    await page.waitForFunction(() => window.copied.includes('Draft sync · ActiveSync 14.1'))
    const draftReport = await page.evaluate(() => window.copied)
    assert(!draftReport.includes(real.email) && !draftReport.includes(device.user))
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
    await page.route('**/owner/health', (route) =>
      route.fulfill({
        json: {
          count: 12,
          twoWay: true,
          events: [{ time: now, action: 'Drafts', note: 'Delete blocked · previous save' }],
          pilot: {
            user: device.user,
            folders: 12,
            ready: true,
            organize: true,
            drafts: true,
            send: 'off',
            limit: 12,
            draftStatus: {
              version: '16.0',
              folderAt: now,
              folderVersion: '16.0',
              save: {
                command: 'Add',
                time: now - 1000,
                version: '16.0',
                format: 'MIME · LF headers',
                result: 'Gmail confirmed',
                details: 'Upload only · Message-ID different · Apple UUID same',
              },
              removal: { note: 'Delete blocked · previous save', time: now },
            },
          },
        },
      }),
    )
    await page.click('#refresh')
    await page.locator('.draft-status').filter({ hasText: 'Delete blocked' }).waitFor()
    await copyActivity.click()
    await page.waitForFunction(() => window.copied.includes('Message-ID different'))
    const comparison = await page.evaluate(() => window.copied)
    assert.match(
      comparison,
      /Gmail confirmed · Upload only · Message-ID different · Apple UUID same · Delete blocked · previous save at/,
    )
    assert(!comparison.includes(real.email) && !comparison.includes(device.user))
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
    const apply = page.getByRole('button', { name: 'Apply trial settings' })
    await page.selectOption('.trial .outgoing', 'self')
    page.once('dialog', (dialog) => {
      assert.match(dialog.message(), /save drafts and update matching drafts/)
      assert.match(dialog.message(), /send only to yourself/)
      return dialog.accept()
    })
    const configured = page.waitForResponse('**/owner/pilot')
    // Saving also rebuilds the dashboard. Let that health request finish
    // before swapping in a new fixture and clicking Refresh again.
    const afterSave = page.waitForResponse('**/owner/health')
    await apply.click()
    await configured
    await afterSave
    assert.equal(setting.drafts, true)
    assert.equal(setting.send, 'self')
    assert(!('matchDrafts' in setting))
    console.log('PASS automatic draft matching, no edit approval controls and independent self-only sending')
    let sendStatus = {
      command: 'SendMail',
      version: '16.0',
      time: now,
      result: 'Gmail accepted the submission',
    }
    await page.route('**/owner/health', (route) =>
      route.fulfill({
        json: {
          events: [{ time: sendStatus.time, action: 'SendMail', note: sendStatus.result }],
          twoWay: true,
          count: 12,
          pilot: {
            user: device.user,
            send: 'self',
            selfConfirmed: true,
            ready: true,
            folders: 12,
            drafts: true,
            limit: 12,
            sendStatus,
          },
        },
      }),
    )
    await page.click('#refresh')
    await page.locator('.trial .send-status').filter({ hasText: 'Gmail accepted the submission' }).waitFor()
    assert.equal(await page.locator('.trial .outgoing option[value=on]').count(), 1)
    await copyActivity.click()
    await page.waitForFunction(() =>
      window.copied.includes('Only to myself · Self-send confirmed · Latest request · SendMail at'),
    )
    const reportSent = await page.evaluate(() => window.copied)
    assert(
      reportSent.includes('Draft sync') &&
        !reportSent.includes(real.email) &&
        !reportSent.includes(device.user),
    )
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
    sendStatus = {
      ...sendStatus,
      time: now + 1000,
      result: 'Only the connected address is allowed in To, without Cc or Bcc',
    }
    await page.click('#refresh')
    const sends = page.locator('.trial .send-status')
    await sends.filter({ hasText: 'Blocked before Gmail · recipient check failed' }).waitFor()
    assert.match(await sends.innerText(), /Self-send confirmed.*Latest request/)
    assert.equal(await page.locator('.trial .outgoing option[value=on]').count(), 1)
    sendStatus = { ...sendStatus, acceptedAt: now, result: 'Blocked before Gmail · Cc present' }
    await page.click('#refresh')
    await sends.filter({ hasText: 'Last Gmail acceptance at' }).waitFor()
    await copyActivity.click()
    await page.waitForFunction(() => window.copied.includes('Last Gmail acceptance at'))
    assert.match(
      await page.evaluate(() => window.copied),
      /Self-send confirmed.*Last Gmail acceptance at.*Latest request.*Cc present/,
    )
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
    console.log('PASS sending status, copy privacy and recipient unlock after self-send')
    const other = { id: 'gmail-other', email: 'other@example.org' }
    await page.route('**/owner/list', (route) =>
      route.fulfill({ json: { ...data, accounts: [...data.accounts, real, other], devices: [device] } }),
    )
    await page.route('**/owner/health', (route) => {
      const first = route.request().postDataJSON().box === real.id
      return route.fulfill({
        json: {
          events: [
            { time: now, action: 'Preview', note: first ? 'Archive · blocked' : 'Change star · blocked' },
          ],
        },
      })
    })
    await page.click('#refresh')
    await page.locator('#accounts .diagnostics > summary').nth(1).click()
    await page.locator('#accounts .activity > summary').nth(1).click()
    await activity.nth(1).getByRole('button', { name: 'Copy recent activity' }).click()
    await page.waitForFunction(() => window.copied.endsWith('Change star · blocked'))
    const second = await page.evaluate(() => window.copied)
    assert(!second.includes('Archive') && !second.includes(other.email) && !second.includes(real.email))
    await activity.first().getByRole('button', { name: 'Copy recent activity' }).click()
    await page.waitForFunction(() => window.copied.endsWith('Archive · blocked'))
    assert(!(await page.evaluate(() => window.copied)).includes('Change star'))
    console.log(
      'PASS Gmail activity copy, 50 events, account isolation, manual selection, empty state and report privacy',
    )
    console.log('PASS trial configuration defaults, narrow phone layout and self-only send gate')
    console.log('PASS Gmail dashboard, mobile layout, protected reload selection and demo separation')
    return { headers, user, password }
  } finally {
    await browser.close()
  }
}
