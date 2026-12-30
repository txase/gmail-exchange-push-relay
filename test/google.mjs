import { pilot } from './pilot.mjs'
import { strict as assert } from 'node:assert'
import { Buffer } from 'node:buffer'
import { generateKeyPair, exportJWK, SignJWT } from 'jose'
import { A, I, B, P, E, sync, newClient, newState } from '../src/mail.ts'
import { encode, decode, sub, all, get, wbxml } from '../src/codec.ts'
import { reconcile, gmailSync } from '../src/inbox.ts'
import { seal, unseal, audience, callback } from '../src/google.ts'

const { publicKey, privateKey } = await generateKeyPair('RS256')
export const mockKey = JSON.stringify({ ...(await exportJWK(publicKey)), kid: 'local', alg: 'RS256' })
export async function signedPush(origin, project, body, target = audience, identity = project) {
  const jwt = await new SignJWT({
    email: 'relay-push@' + identity + '.iam.gserviceaccount.com',
    email_verified: true,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'local' })
    .setIssuedAt()
    .setIssuer('https://accounts.google.com')
    .setSubject('local')
    .setAudience(target)
    .setExpirationTime('30m')
    .sign(privateKey)
  const r = await fetch(origin + '/push/gmail', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + jwt, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      subscription: 'projects/' + project + '/subscriptions/gmail-relay-push',
      message: {
        messageId: '1',
        data: Buffer.from(JSON.stringify(body)).toString('base64'),
      },
    }),
  })
  return r.status
}

async function checkUpgrade() {
  const state = { ...newState(), mailbox: 'local@example.org' }
  const ids = Array.from({ length: 12 }, (_, i) => 'r' + i)
  const listing = { ids, unread: new Set(ids), more: false }
  reconcile(state, listing)
  delete state.flagsTracked
  const old = newClient()
  old.keys['2'] = state.rev
  listing.unread = new Set(['r0', 'r7'])
  reconcile(state, listing)
  const request = (key) =>
    A('Sync', A('Collections', A('Collection', A('CollectionId', '2'), A('SyncKey', key))))
  const collection = (root) => sub(sub(root, 'Collections'), 'Collection')
  const seen = new Set()
  for (let page = 0; page < 6; page++) {
    const syncPage = () =>
      gmailSync(request(old.keys['2']), state, old, () =>
        assert.fail('Unexpected MIME fetch on Read correction'),
      )
    const col = collection(await syncPage())
    const changes = all(sub(col, 'Commands'), 'Change')
    assert.equal(changes.length, 2)
    for (const item of changes) {
      const message = state.messages.find((m) => m.id === get(item, 'ServerId'))
      const flag = sub(sub(item, 'ApplicationData'), 'Read')
      assert.equal(flag.value, listing.unread.has(message.remote) ? '0' : '1')
      // Literal MS-ASWBXML Email:Read on code page 2.
      assert.equal(encode(flag).toString('hex'), '03016a00000255033' + flag.value + '0001')
      seen.add(message.id)
    }
  }
  assert.equal(seen.size, 12)
  const revision = state.rev
  reconcile(state, listing)
  assert.equal(state.rev, revision)
  listing.unread.add('r11')
  reconcile(state, listing)
  const fresh = newClient()
  const added = new Set()
  let key = 1
  for (let i = 0; i < 6; i++) {
    const parts = () =>
      collection(sync(request(key), state, fresh, (m) => A('ApplicationData', E('Read', m.read ? 1 : 0))))
    const col = parts()
    assert.deepEqual(parts(), col)
    const batch = all(sub(col, 'Commands'), 'Add')
    assert.equal(batch.length, 2)
    for (const item of batch) added.add(get(item, 'ServerId'))
    key = get(col, 'SyncKey')
  }
  assert.equal(added.size, 12)
  console.log(
    'PASS existing Inbox read backfill, literal Email:Read tokens and initial page replay after flag changes',
  )
}
export async function google(origin, t) {
  assert.equal(new URL(origin).hostname, 'localhost')
  await checkUpgrade()
  const sample = seal(t.VAULT_KEY, 'one', { secret: 'sample' })
  assert.equal(unseal(t.VAULT_KEY, 'one', sample).secret, 'sample')
  assert.throws(() => unseal(t.VAULT_KEY, 'two', sample))
  const headers = { ...t.headers, 'Content-Type': 'application/json' }
  const owner = async (path, data = {}) => {
    const r = await fetch(origin + '/owner/' + path, { method: 'POST', headers, body: JSON.stringify(data) })
    assert.equal(r.status, 200, path + ' HTTP ' + r.status)
    return r.json()
  }
  assert((await owner('setup-script')).script.includes('gcloud projects create'))
  const project = 'mail-relay-local'
  for (const [code, expected] of [
    ['invalid-client', /rejected the web client/],
    ['redirected', /unexpected redirect/],
    ['no-refresh', /refresh token/],
    ['denied', /did not authorize/],
  ]) {
    const grant = new URL((await owner('connect')).url)
    const state = grant.searchParams.get('state')
    const query = code === 'denied' ? 'error=access_denied' : 'code=' + code
    const r = await fetch(origin + '/oauth/google/callback?' + query + '&state=' + state, {
      headers,
      redirect: 'manual',
    })
    assert.equal(r.status, 303)
    assert.equal(r.headers.get('Location'), origin + '/#failed')
    const result = await owner('list')
    assert.match(result.connectionError, expected)
    assert(!JSON.stringify(result).includes('PRIVATE_PROVIDER_DATA'))
    assert.equal(result.accounts.length, 1)
  }
  console.log('PASS sanitized OAuth errors and blocked redirects')
  const test = async (who) => {
    const u = new URL((await owner('connect')).url)
    assert.equal(u.searchParams.get('scope'), 'https://www.googleapis.com/auth/gmail.readonly')
    assert.equal(u.searchParams.get('redirect_uri'), callback)
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
    const state = u.searchParams.get('state')
    async function redirect(val, h = headers) {
      const r = await fetch(origin + '/oauth/google/callback?code=' + who + '&state=' + val, {
        headers: h,
        redirect: 'manual',
      })
      return r.headers.get('Location')?.split('#')[1] || r.status
    }
    assert.equal(await redirect(state, {}), 403)
    assert.equal(await redirect('wrong'), 'failed')
    assert.equal(await redirect(state), 'connected')
    assert.equal(await redirect(state), 'failed')
    const list = await owner('list')
    assert.equal(list.connectionError, undefined)
    assert(!JSON.stringify(list).includes('local-secret'))
    const box = list.accounts.find((a) => a.email === who + '@example.org').id
    const d = await owner('issue', { box, label: 'Mail ' + who })
    const request = async (n, expected = 200, user = d.user, login = d, protocol = {}) => {
      const compact =
        protocol.compact &&
        Buffer.from([
          protocol.compact,
          protocol.code ?? 0,
          0,
          0,
          10,
          ...Buffer.from('SameDevice'),
          0,
          0,
        ]).toString('base64')
      const query =
        compact ||
        'Cmd=' +
          (protocol.command ?? n.name) +
          '&DeviceId=' +
          (protocol.device ?? 'SameDevice') +
          '&User=' +
          user
      const r = await fetch(origin + '/Microsoft-Server-ActiveSync?' + query, {
        method: 'POST',
        headers: {
          'Content-Type': wbxml,
          ...(protocol.header ? { 'MS-ASProtocolVersion': protocol.header } : {}),
          // A phone cannot choose the arrival time in the owner report.
          ...(n.name === 'Find' ? { 'X-Relay-Find-Received': '1' } : {}),
          authorization: 'Basic ' + Buffer.from(login.user + ':' + login.password).toString('base64'),
        },
        body: encode(n),
        signal: AbortSignal.timeout(14000),
      })
      assert.equal(r.status, expected, n.name)
      protocol.headers?.(r.headers)
      if (r.status === 200) {
        const bytes = new Uint8Array(await r.arrayBuffer())
        return bytes.length ? decode(bytes) : null
      }
    }
    let key = '0'
    const sync = async (whole = false, commands) => {
      const response = await request(
        A(
          'Sync',
          A(
            'Collections',
            A(
              'Collection',
              A('CollectionId', '2'),
              A('SyncKey', key),
              commands,
              A('Options', B('BodyPreference', B('Type', 1))),
            ),
          ),
        ),
      )
      const col = sub(sub(response, 'Collections'), 'Collection')
      assert.equal(get(col, 'Status'), '1')
      key = get(col, 'SyncKey')
      return whole ? col : sub(sub(col, 'Commands'), 'Add')
    }
    await sync()
    const item = await sync()
    const app = sub(item, 'ApplicationData')
    assert.equal(get(app, 'Subject'), who + '-original')
    assert.equal(get(app, 'Read'), '0')
    assert.equal(sub(app, 'Read').page, 2)
    assert.equal(get(sub(app, 'Body'), 'Data'), 'Body of ' + who)
    const ref = get(sub(sub(app, 'Attachments'), 'Attachment'), 'FileReference')
    const file = await request(
      I('ItemOperations', I('Fetch', B('FileReference', ref), I('Options', I('Range', '1-5')))),
    )
    assert.equal(
      Buffer.from(get(sub(sub(sub(file, 'Response'), 'Fetch'), 'Properties'), 'Data'), 'base64').toString(),
      ('file-' + who).slice(1, 6),
    )
    const raw = await request(
      I(
        'ItemOperations',
        I(
          'Fetch',
          A('CollectionId', '2'),
          A('ServerId', get(item, 'ServerId')),
          I('Options', A('MIMESupport', 2), B('BodyPreference', B('Type', 4))),
        ),
      ),
    )
    const props = sub(sub(sub(raw, 'Response'), 'Fetch'), 'Properties')
    assert.equal(get(props, 'Read'), '0')
    assert.equal(get(sub(props, 'Body'), 'Data'), 'Subject: ' + who + '\r\n\r\nBody of ' + who)
    await request(A('Sync'), 401, 'unknown@example.org')
    const health = await owner('health', { box })
    assert(health.expires > Date.now())
    assert.equal(health.count, 1)
    assert.equal(health.unread, 1)
    assert.equal(health.listening, 0)
    assert(health.lastSync && health.lastFetch)
    assert(health.events.length)
    assert(!JSON.stringify(health).includes('original'))
    for (const e of health.events) assert.deepEqual(Object.keys(e).sort(), ['action', 'note', 'time'])
    return {
      box,
      sync,
      request,
      user: d.user,
      capabilities: async () =>
        (
          await fetch(origin + '/Microsoft-Server-ActiveSync', {
            method: 'OPTIONS',
            headers: { authorization: 'Basic ' + Buffer.from(d.user + ':' + d.password).toString('base64') },
          })
        ).headers,
      get key() {
        return key
      },
      restart: async () => {
        key = '0'
        await sync()
        return sync()
      },
    }
  }
  const a = await test('one')
  const receipt = await owner('capture-unread', { box: a.box })
  assert.deepEqual(Object.keys(receipt).sort(), ['capturedAt', 'count'])
  assert.equal(receipt.count, 29)
  assert.equal(
    (
      await fetch(origin + '/owner/export-unread', {
        method: 'POST',
        headers: { origin, 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).status,
    401,
  )
  const b = await test('two')
  console.log(
    'PASS two Google identities, OAuth state and replay, same iPhone ID, distinct inboxes, Gmail MIME and attachment ranges',
  )
  const push = (target, identity = project, historyId = 2) =>
    signedPush(origin, project, { emailAddress: 'one@example.org', historyId }, target, identity)
  assert.equal(await push('https://example.org'), 401)
  assert.equal(await push(audience, 'wrong-project'), 401)
  const waitForListener = async (mailbox) => {
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, 80))
      const h = await owner('health', { box: mailbox.box })
      if (h.listening === 1) {
        assert.equal(h.heartbeat, 120)
        return
      }
    }
    assert.fail('Waiting Ping not visible in Gmail health')
  }
  const listen = () =>
    a.request(
      P('Ping', P('HeartbeatInterval', 120), P('Folders', P('Folder', P('Id', '2'), P('Class', 'Email')))),
    )
  const ping = listen()
  await waitForListener(a)
  await fetch(origin + '/__localMail')
  assert.equal(await push(audience), 204)
  assert.equal(get(await ping, 'Status'), '2')
  assert.equal(await push(audience), 204)
  assert.equal(get(sub(await a.sync(), 'ApplicationData'), 'Subject'), 'one-new')
  assert.equal(await b.sync(), undefined)
  const current = await owner('health', { box: a.box })
  assert.equal(current.count, 2)
  assert.deepEqual(current.backup, receipt)
  assert(!JSON.stringify(current).includes('private-id-'))
  assert.deepEqual(await owner('capture-unread', { box: a.box }), receipt)
  const file = await owner('export-unread', { box: a.box })
  assert.equal(file.messageIds.length, 29)
  assert.equal(file.messageIds.at(-1), 'final')
  assert.equal(file.capturedAt, receipt.capturedAt)
  assert.equal(file.account, 'one@example.org')
  assert.deepEqual(file.labels, ['INBOX', 'UNREAD'])
  console.log('PASS immutable paginated unread Inbox backup, aggregate receipt and passkey-gated download')
  assert(current.notified)
  assert.equal(current.listening, 0)
  assert.equal((await owner('health', { box: b.box })).notified, undefined)
  const waiting = listen()
  await waitForListener(a)
  await owner('reload', { user: a.user })
  assert.equal(get(await waiting, 'Status'), '2')
  const response = await a.request(
    A('Sync', A('Collections', A('Collection', A('CollectionId', '2'), A('SyncKey', '3')))),
  )
  const col = sub(sub(response, 'Collections'), 'Collection')
  assert.equal(get(col, 'Status'), '3')
  assert.equal(get(col, 'SyncKey'), '0')
  assert.equal(get(sub(await a.restart(), 'ApplicationData'), 'Subject'), 'one-original')
  assert.equal(await a.sync(), undefined)
  assert.equal(await b.sync(), undefined)
  console.log('PASS per-account Gmail health, live Ping status and one-shot paired Inbox reload')
  const before = await owner('health', { box: b.box })
  await fetch(origin + '/__localMissed')
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, before.last + 10100 - Date.now())))
  const missed = await b.sync()
  assert.equal(get(sub(missed, 'ApplicationData'), 'Subject'), 'two-new')
  assert.equal((await owner('health', { box: b.box })).count, 2)
  await fetch(origin + '/__localStale')
  const moved = await b.request(
    I(
      'ItemOperations',
      I('Fetch', A('CollectionId', '2'), A('ServerId', get(missed, 'ServerId'))),
      I('Fetch', A('CollectionId', '2'), A('ServerId', '2:2')),
    ),
  )
  assert.deepEqual(
    all(sub(moved, 'Response'), 'Fetch').map((x) => get(x, 'Status')),
    ['6', '1'],
  )
  assert.equal(get(sub(await b.restart(), 'ApplicationData'), 'Subject'), 'two-original')
  assert.equal((await owner('health', { box: b.box })).count, 1)
  console.log(
    'PASS missed push recovered on Sync, disappearing message recovered mid-page and isolated fetch failures',
  )
  for (const [change, history, flag, count] of [
    ['Read', 3, '1', 1],
    ['Unread', 4, '0', 2],
  ]) {
    const next = listen()
    await waitForListener(a)
    await fetch(origin + '/__local' + change)
    assert.equal(await push(audience, project, history), 204)
    assert.equal(get(await next, 'Status'), '2')
    const result = await a.sync(true)
    const changes = sub(result, 'Commands').children
    assert.equal(changes.length, 1)
    assert.equal(changes[0].name, 'Change')
    assert.equal(get(changes[0], 'ServerId'), '2:2')
    const data = sub(changes[0], 'ApplicationData')
    assert.deepEqual(
      data.children.map((x) => x.name),
      ['Read'],
    )
    assert.equal(get(data, 'Read'), flag)
    const h = await owner('health', { box: a.box })
    assert.equal(h.unread, count)
    assert.equal(h.unreadTotal, count)
    assert.equal(sub(await a.sync(true), 'Commands'), undefined)
    assert.equal(sub(await b.sync(true), 'Commands'), undefined)
  }
  console.log('PASS Gmail read and unread flags wake Ping and send only Read with a stable ID')
  const writes = async () => (await fetch(origin + '/__localWrites')).json()
  const change = (flag, id = '2:2') =>
    A('Commands', A('Change', A('ServerId', id), A('ApplicationData', flag)))
  const mark = (read) => change(E('Read', read))
  const status = (col) => get(sub(sub(col, 'Responses'), 'Change'), 'Status')
  const statusFor = async (mailbox, ops) => status(await mailbox.sync(true, ops))
  const authorizeWrites = async (code) => {
    const u = new URL((await owner('connect', { box: a.box, mode: 'read-sync' })).url)
    assert.equal(u.searchParams.get('scope'), 'https://www.googleapis.com/auth/gmail.modify')
    assert.equal(u.searchParams.get('login_hint'), 'one@example.org')
    const r = await fetch(
      origin + '/oauth/google/callback?code=' + code + '&state=' + u.searchParams.get('state'),
      { headers, redirect: 'manual' },
    )
    return r.headers.get('Location')?.split('#')[1]
  }
  const mode = async (mailbox) => (await owner('health', { box: mailbox.box })).twoWay
  assert.equal(await statusFor(a, mark(1)), '6')
  for (const code of ['one', 'edit-extra', 'edit-two', 'edit-failed']) {
    assert.equal(await authorizeWrites(code), 'failed')
    assert.equal(await mode(a), false)
    assert.equal(await mode(b), false)
    assert.deepEqual((await owner('health', { box: a.box })).backup, receipt)
  }
  assert.equal(await authorizeWrites('edit-one'), 'connected')
  assert.equal(await mode(a), true)
  assert.equal(await mode(b), false)
  const pending = a.key
  assert.equal(await statusFor(a, mark(1)), '6')
  assert.notEqual(a.key, pending)
  assert.equal(await statusFor(a, mark(2)), '6')
  assert.equal(await statusFor(a, change(E('Subject', 'different'))), '6')
  assert.equal(await statusFor(a, change(E('Read', 1), '2:999')), '8')
  assert.equal(await statusFor(b, mark(1)), '6')
  const del = await a.sync(true, A('Commands', A('Delete', A('ServerId', '2:2'))))
  assert.equal(get(sub(sub(del, 'Responses'), 'Delete'), 'Status'), '6')
  const fetchOnly = await a.sync(true, A('Commands', A('Fetch', A('ServerId', '2:2'))))
  assert.equal(get(sub(sub(sub(fetchOnly, 'Responses'), 'Fetch'), 'ApplicationData'), 'Read'), '0')
  assert.deepEqual(await writes(), [])
  const explicit = (key, read) =>
    A('Sync', A('Collections', A('Collection', A('CollectionId', '2'), A('SyncKey', key), mark(read))))
  await fetch(origin + '/__localArchive')
  assert.equal(await statusFor(a, mark(1)), '8')
  await fetch(origin + '/__localRefuse')
  await a.request(explicit(a.key, 1), 503)
  assert.equal((await owner('health', { box: a.box })).unread, 2)
  assert.deepEqual(await writes(), [])
  await fetch(origin + '/__localNormal')
  const other = await owner('issue', { box: a.box, label: 'Read observer' })
  let otherKey = '0'
  const observe = async () => {
    const root = await a.request(
      A('Sync', A('Collections', A('Collection', A('CollectionId', '2'), A('SyncKey', otherKey)))),
      200,
      other.user,
      other,
    )
    const part = sub(sub(root, 'Collections'), 'Collection')
    assert.equal(get(part, 'Status'), '1')
    otherKey = get(part, 'SyncKey')
    return sub(part, 'Commands')
  }
  await observe()
  assert.equal(all(await observe(), 'Add').length, 2)
  const originalKey = a.key
  for (const read of [1, 0]) {
    const response = await a.sync(true, mark(read))
    assert.equal(sub(response, 'Responses'), undefined)
    assert(!sub(response, 'Commands'))
    const observed = all(await observe(), 'Change')
    assert.equal(observed.length, 1)
    assert.equal(get(observed[0], 'ServerId'), '2:2')
    assert.equal(get(sub(observed[0], 'ApplicationData'), 'Read'), String(read))
    assert(!(await observe()))
    assert.equal((await owner('health', { box: a.box })).unread, 2 - read)
    assert.equal(sub(await a.sync(true), 'Commands'), undefined)
  }
  await owner('revoke', { user: other.user })
  console.log('PASS same-mailbox second login gets both read changes, originating login gets neither')
  await a.request(explicit(originalKey, 1))
  assert.deepEqual(await writes(), ['read', 'unread'])
  await a.restart()
  assert.deepEqual((await owner('health', { box: a.box })).backup, receipt)
  assert.equal((await owner('disable-read-sync', { box: a.box })).twoWay, false)
  assert.equal(await statusFor(a, mark(1)), '6')
  assert.deepEqual(await writes(), ['read', 'unread'])
  console.log(
    'PASS two-way opt-in, same account, rollback, initial sync barrier, Read-only changes, failure, replay and disable',
  )
  await fetch(origin + '/__localOlder')
  assert.equal(await push(audience, project, 5), 204)
  const narrow = await owner('health', { box: a.box })
  assert.equal(narrow.unreadTotal, 30)
  assert.equal(narrow.unread, 2)
  assert.equal(narrow.includeOlder, false)
  const wide = await owner('unread-window', { box: a.box, mode: 'include' })
  assert.equal(wide.unread, 30)
  assert.equal(wide.count, 30)
  const added = new Set()
  for (let page = 0; page < 14; page++) {
    const col = await a.sync(true)
    const items = all(sub(col, 'Commands'), 'Add')
    assert.equal(items.length, 2)
    for (const item of items) {
      assert.equal(get(sub(item, 'ApplicationData'), 'Read'), '0')
      added.add(get(item, 'ServerId'))
    }
    assert.equal(!!sub(col, 'MoreAvailable'), page < 13)
  }
  assert.equal(added.size, 28)
  assert.equal(sub(await a.sync(true), 'Commands'), undefined)
  assert.equal((await owner('health', { box: b.box })).count, 1)
  assert.deepEqual((await owner('health', { box: a.box })).backup, receipt)
  assert.equal((await owner('unread-window', { box: a.box, mode: 'recent' })).count, 2)
  console.log('PASS optional older unread window over 14 pages, no duplicates, backup unchanged')
  await fetch(origin + '/__trialStart')
  assert.equal(await authorizeWrites('edit-one'), 'connected')
  await pilot({ a, b, origin, owner, headers, receipt, push, project })
  await owner('disconnect', { box: a.box })
  await a.request(A('Sync'), 401)
  assert.equal(await b.sync(), undefined)
  await owner('logout')
  assert.equal((await fetch(origin + '/api/status', { headers })).status, 401)
  console.log('PASS signed Pub/Sub identity, audience, routing, Ping, disconnect and session logout')
}
