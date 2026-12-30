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
kv.put('pilot', preview)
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
const old = get(folders, 'SyncKey')
assert.equal(get(sub(sub(folders, 'Changes'), 'Add'), 'ServerId'), 'p2')
await sync('p6', 0)
const archive = await sync('p6', 1)
assert.equal(items(archive).length, 2)
assert(items(archive).every((x) => get(x, 'ServerId').startsWith('p6:')))
const stale = await sync('2', 55)
assert.equal(get(await send('Sync'), 'Status'), '16')
await sync('p6', get(part(archive), 'SyncKey'))
assert.deepEqual(kv.get('lastFolders'), ['p6'])
const ping = await send('Ping', undefined, '&seconds=600&folders=2')
const empty = await send('Sync')
const health = await control('health')
console.log(
  'Legacy preview: stale Inbox Sync status',
  get(stale, 'Status'),
  'Ping status',
  get(ping, 'Status'),
  'next empty Sync status',
  get(empty, 'Status'),
  'Inbox ready',
  health.pilot.ready,
)
assert.equal(get(stale, 'Status'), '12')
assert.equal(get(ping, 'Status'), '7')
assert.equal(health.pilot.ready, false)

assert.equal(get(empty, 'Status'), '16')
assert(!part(empty))
const oldArchiveKey = get(part(archive), 'SyncKey')
const archivedIds = items(archive).map((item) => get(item, 'ServerId'))
const oldArchiveView = kv.get('view:p6')
const before = requests
await control('reload')
assert.equal(requests, before)
assert.deepEqual(kv.get('view:p6'), oldArchiveView)
assert.equal(kv.get('pilot').organize, false)
assert.equal(kv.get('pilot').send, 'off')
assert.equal(kv.get('pilot').drafts, false)
assert.equal(kv.get('connection').writeAfter, 1)
assert.equal(get(await sync('p2', 55), 'Status'), '12')
assert.equal(get(await send('Ping', undefined, '&seconds=600&folders=2'), 'Status'), '7')
const rebind = await tree(old)
const delta = sub(rebind, 'Changes')
assert.equal(get(delta, 'Count'), '2')
assert.equal(get(sub(delta, 'Delete'), 'ServerId'), 'p2')
assert.equal(get(sub(delta, 'Add'), 'ServerId'), '2')
assert.equal(get(sub(delta, 'Add'), 'Type'), '2')
assert.equal(get(sub(await tree(get(rebind, 'SyncKey')), 'Changes'), 'Count'), '0')
const wake = await send('Ping', undefined, '&seconds=600&folders=2')
assert.equal(get(wake, 'Status'), '2')
assert.equal(get(sub(wake, 'Folders'), 'Folder'), '2')
assert.equal(kv.get('events')[0].note, 'Changes waiting · immediate reply · signaled Inbox')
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
assert((await control('health')).pilot.ready)
assert.equal((await control('health')).backup.count, 29)
const readId = get(
  items(synced).find((x) => get(sub(x, 'ApplicationData'), 'Read') === '1'),
  'ServerId',
)
assert(readId)
const action = await send(
  'MoveItems',
  M('MoveItems', M('Move', M('SrcMsgId', readId), M('SrcFldId', '2'), M('DstFldId', 'p6'))),
)
assert.equal(get(sub(action, 'Response'), 'Status'), '5')
assert((await control('health')).events.some((e) => e.action === 'Preview' && e.note === 'Archive · blocked'))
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
console.log(
  'PASS legacy preview upgrade, Inbox-only restart, Ping, Archive preserved, read-only move, explicit and repeated Inbox isolation',
)

await readRoundTrip({ kv, box, sync, part, control })
await labelRoundTrip({ kv, box, send, sync, part, control, oldFolders: folders, readId, inboxKey: key })
