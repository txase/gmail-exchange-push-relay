// Isolated upgrade fixture. Load the real Mailbox with an in-memory store and
// the old preview settings. No credentials or connections to live services.
import { labelRoundTrip } from './labels.mjs'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { randomBytes } from 'node:crypto'
import { seal } from '../src/google.ts'
import { newState, A, F, M } from '../src/mail.ts'
import { encode, decode, sub, all, get } from '../src/codec.ts'
import { fakeGmail } from './pilot-google.ts'

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers')
      return {
        shortCircuit: true,
        url: 'data:text/javascript,export class DurableObject {constructor(ctx,env){this.ctx=ctx;this.env=env}}',
      }
    if (specifier.endsWith('.html') || specifier.endsWith('.sh'))
      return { shortCircuit: true, url: 'data:text/javascript,export default ""' }
    return next(specifier, context)
  },
})
const { Mailbox } = await import('../src/index.ts')
const { pushScope } = await import('./push-scope.mjs')
const { readRoundTrip } = await import('./read-echo.mjs')
const { exerciseTiming } = await import('./find-timing.mjs')
hooks.deregister()
const values = new Map()
const kv = {
  data: values,
  list: ({ prefix }) => new Map([...values].filter(([k]) => k.startsWith(prefix))),
  get(key) {
    return structuredClone(values.get(key))
  },
  put(key, value) {
    values.set(key, structuredClone(value))
  },
  delete(key) {
    values.delete(key)
  },
}
const vault = randomBytes(32).toString('base64url')
const id = 'gmail-local',
  device = 'preview',
  email = 'test@example.org'
const preview = {
  user: 'test',
  device,
  version: 'old',
  limit: 12,
  organize: false,
  drafts: false,
  send: 'off',
}
kv.put('connection', {
  id,
  writeAfter: 1,
  encrypted: seal(vault, id, { email, refresh: 'dummy', client: 'dummy', secret: 'dummy', modify: true }),
})
kv.put('pilot', { ...preview, stableInbox: true, draftVersion: 'preserved' })
kv.put('mail', { ...newState(), mailbox: email })
kv.put('d:' + device, { keys: { 2: 55 }, prefs: {}, heartbeat: 600, folders: ['2'] })
kv.put('unreadReceipt', { count: 29 })
let requests = 0
globalThis.fetch = async (url, options) => {
  const u = new URL(url)
  if (u.origin === 'https://oauth2.googleapis.com')
    return Response.json({ access_token: 'dummy', expires_in: 3600 })
  assert.equal(u.origin, 'https://gmail.googleapis.com')
  assert.equal(options.method, 'GET')
  requests++
  return fakeGmail(u.pathname.split('/me/')[1], new Request(url, options), u)
}
await exerciseTiming({ Mailbox, kv, device, preview, vault })
await pushScope({ Mailbox, kv, device, email, preview, vault })
const box = new Mailbox(
  { storage: { kv, setAlarm: async () => {} }, getWebSockets: () => [] },
  { VAULT_KEY: vault },
)
const send = async (name, n, params = '') => {
  const r = await box.fetch(
    new Request('https://mailbox/' + name + '?remote=1&id=' + device + params, {
      method: 'POST',
      body: n ? encode(n) : undefined,
    }),
  )
  assert.equal(r.status, 200, name)
  return decode(new Uint8Array(await r.arrayBuffer()))
}
const control = async (name) => {
  const r = await box.fetch(
    new Request('https://mailbox/_' + name, { method: 'POST', body: JSON.stringify({ device }) }),
  )
  assert.equal(r.status, 200)
  return r.json()
}
const tree = (key) => send('FolderSync', F('FolderSync', F('SyncKey', key)))
const sync = (f, key, ...ops) =>
  send('Sync', A('Sync', A('Collections', A('Collection', A('SyncKey', key), A('CollectionId', f), ...ops))))
const part = (n) => sub(sub(n, 'Collections'), 'Collection')
const items = (n) => all(sub(part(n), 'Commands'), 'Add')
const folders = await tree(0)
assert.equal(get(sub(sub(folders, 'Changes'), 'Add'), 'ServerId'), '2')
assert.equal(kv.get('pilot'), undefined)
assert.equal(kv.get('sessions')[0].version, 'preserved')
assert.equal((await control('health')).needsAuthorization, false)
const working = kv.get('connection')
kv.put('connection', { id, encrypted: working.encrypted })
assert.equal((await control('health')).needsAuthorization, true)
assert.equal(
  (await box.fetch(new Request('https://mailbox/Sync?id=' + device, { method: 'POST' }))).status,
  403,
)
kv.put('connection', working)
await sync('p6', 0)
const archive = await sync('p6', 1)
const archivedIds = items(archive).map((item) => get(item, 'ServerId'))
assert.equal(archivedIds.length, 2)
const oldArchiveKey = get(part(archive), 'SyncKey')
const previous = await sync('2', 55)
assert.equal(get(part(previous), 'Status'), '3')
assert.equal(get(await send('Sync'), 'Status'), '16')
const init = await sync('2', 0)
assert.equal(get(part(init), 'SyncKey'), '1')
const synced = await sync('2', 1)
const key = get(part(synced), 'SyncKey')
assert.equal(get(part(synced), 'CollectionId'), '2')
const subjects = items(synced)
  .map((x) => get(sub(x, 'ApplicationData'), 'Subject'))
  .sort()
assert.deepEqual(subjects, ['invoice recent', 'invoice second'])
assert((await control('device-status')).synced)
assert.equal(kv.get('unreadReceipt').count, 29)
const readId = get(
  items(synced).find((x) => get(sub(x, 'ApplicationData'), 'Read') === '1'),
  'ServerId',
)
assert(readId)
const backArchive = await sync('p6', oldArchiveKey)
assert.equal(get(part(backArchive), 'CollectionId'), 'p6')
assert.equal(items(backArchive).length, 0)
assert.deepEqual(
  kv
    .get('view:p6')
    .state.messages.map((x) => x.id)
    .sort(),
  archivedIds.sort(),
)
const backInbox = await sync('2', key)
assert.equal(get(part(backInbox), 'CollectionId'), '2')
assert(!sub(part(backInbox), 'Commands'))
assert.equal(get(part(await send('Sync')), 'CollectionId'), '2')
assert(kv.get('view:2').state.messages.some((m) => m.id === readId && m.read))
assert(!kv.get('trialInboxReload'))
console.log('PASS legacy login and grant upgrade, Archive preserved, explicit and repeated Inbox isolation')

await readRoundTrip({ kv, box, sync, part, control })
await labelRoundTrip({ kv, box, send, sync, part, control, oldFolders: folders, readId, inboxKey: key })

// A refresh failure must distinguish an expired grant from a temporary outage.
let alarmAt
const retryBox = new Mailbox(
  {
    storage: {
      kv,
      setAlarm: async (at) => {
        alarmAt = at
      },
    },
    getWebSockets: () => [],
  },
  { VAULT_KEY: vault },
)
const refresh = async (response) => {
  globalThis.fetch = async () => response
  const failure = await retryBox.fetch(new Request('https://mailbox/_resync', { method: 'POST', body: '{}' }))
  assert.equal(failure.status, 503)
  return control('health')
}
const unavailable = await refresh(new Response(null, { status: 503 }))
assert.equal(unavailable.needsAuthorization, false)
assert.equal(unavailable.limited, false)
assert.equal(unavailable.nextCheck, alarmAt)
assert(alarmAt > Date.now() + 890000 && alarmAt <= Date.now() + 900000)
const limited = await refresh(new Response(null, { status: 429 }))
assert.equal(limited.limited, true)
assert.equal(limited.nextCheck, alarmAt)
const retry = () => retryBox.fetch(new Request('https://mailbox/_resync', { method: 'POST', body: '{}' }))
assert.equal((await retry()).status, 429)
kv.put('health', { ...kv.get('health'), nextCheck: Date.now() - 1 })
assert.equal(
  (await refresh(Response.json({ error: 'invalid_grant' }, { status: 400 }))).needsAuthorization,
  true,
)
assert.equal((await control('device-status')).needsAuthorization, true)
assert.equal((await retry()).status, 409)
console.log('PASS expired authorization, quota waits and scheduled retries for transient failures')

// An inactive watch keeps polling, while a rejected renewal can leave a
// valid watch in place. Check the exact deadlines returned to the owner.
kv.put('connection', {
  id,
  authorized: true,
  encrypted: seal(vault, id, {
    email,
    refresh: 'dummy',
    client: 'dummy',
    secret: 'dummy',
    push: true,
    project: 'relay-test',
  }),
})
kv.delete('health')
kv.put('sessions', [])
let watchStatus = 503,
  snapshotStatus = 200
globalThis.fetch = async (url) => {
  const u = new URL(url)
  if (u.origin === 'https://oauth2.googleapis.com')
    return Response.json({ access_token: 'dummy', expires_in: 3600 })
  assert.equal(u.origin, 'https://gmail.googleapis.com')
  if (u.pathname.endsWith('/watch'))
    return Response.json({ expiration: String(Date.now() + 86400000) }, { status: watchStatus })
  assert(u.pathname.endsWith('/messages'))
  return Response.json(
    snapshotStatus === 200 ? { messages: [] } : { error: { errors: [{ reason: 'rateLimitExceeded' }] } },
    { status: snapshotStatus },
  )
}
assert.equal((await retry()).status, 200)
const polling = await control('health')
assert.equal(polling.watchIssue, 'failed')
assert.equal(polling.failed, false)
assert.equal(polling.expires, 0)
assert.equal(polling.nextCheck, alarmAt)
assert.equal(alarmAt, polling.last + 900000)
assert(polling.retryWatchAt > Date.now() + 3590000)
const due = Date.now() + 30000
// No sends are required to finish cleaning an old backlog. Visits in
// the same hour should not scan receipts on every Gmail notification.
kv.put('out:old', { at: Date.now() - 31 * 86400000, fingerprint: 'blocked' })
kv.put('health', { ...kv.get('health'), renew: due })
await retryBox.alarm()
assert.equal(alarmAt, due)
assert(kv.get('out:old'))
watchStatus = 200
assert.equal((await retry()).status, 200)
const restored = await control('health')
assert.equal(restored.watchIssue, undefined)
assert.equal(restored.retryWatchAt, undefined)
assert(restored.expires > Date.now())
assert.equal(restored.nextCheck, restored.last + 1800000)
watchStatus = 429
assert.equal((await retry()).status, 200)
assert.equal((await control('health')).watchIssue, 'quota')
assert.equal((await control('health')).expires, restored.expires)
assert.equal((await retry()).status, 429)
snapshotStatus = 403
await retryBox.alarm()
assert.equal((await control('health')).limited, true)
snapshotStatus = 200
watchStatus = 200
kv.put('health', { ...kv.get('health'), renew: 0, nextReceiptSweep: 0 })
await retryBox.alarm()
assert.equal(kv.get('out:old'), undefined)
assert.equal((await control('health')).limited, undefined)
assert.equal((await control('health')).watchIssue, undefined)
// The Inbox can fail in the same attempt as a watch renewal. Keep
// the Google quota deadline across the earlier Inbox retry.
watchStatus = 429
snapshotStatus = 503
assert.equal((await retry()).status, 503)
const combined = await control('health')
assert.equal(combined.failed, true)
assert.equal(combined.watchIssue, 'quota')
assert(combined.retryWatchAt > combined.nextCheck)
assert.equal((await retry()).status, 429)
snapshotStatus = 200
watchStatus = 200
await retryBox.alarm()
assert.equal((await control('health')).failed, false)
assert.equal((await control('health')).retryWatchAt, combined.retryWatchAt)
console.log('PASS polling, renewal deadline, live watch preservation, quota and automatic recovery')
