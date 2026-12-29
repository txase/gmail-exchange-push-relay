import assert from 'node:assert/strict'
import { encode, decode, get, sub } from '../src/codec.ts'
import { A, B, E, F, I, prefs } from '../src/mail.ts'
import { C } from '../src/submit.ts'
import { Reader } from '../src/inbox.ts'
import { refreshView, view as newView } from '../src/folders.ts'

// Test both manual Sent sync and a push with both folders watched.
export async function pushScope(fixture) {
  await exercise(fixture, true)
  await exercise(fixture, false)
  await sentWindow(fixture.email)
}
async function exercise({ Mailbox, kv: original, device, email, preview, vault }, inboxOnly) {
  const subject = inboxOnly ? 'Relay 7395' : 'Weekend plans'
  const data = new Map(original.data)
  const kv = {
    get: (k) => structuredClone(data.get(k)),
    put: (k, v) => data.set(k, structuredClone(v)),
    delete: (k) => data.delete(k),
    list: ({ prefix }) => new Map([...data].filter(([k]) => k.startsWith(prefix))),
  }
  const initial = { ...preview, stableInbox: true, send: 'on', drafts: true, organize: true }
  kv.put('pilot', initial)
  const store = { kv, setAlarm: async () => {}, sync: async () => {} }
  const sockets = []
  const box = new Mailbox(
    {
      storage: store,
      getWebSockets: (id) => sockets.filter((s) => !id || s.deserializeAttachment().device === id),
    },
    { VAULT_KEY: vault },
  )
  const choose = async (inboxPushOnly) => {
    const response = await box.fetch(
      new Request('https://mailbox/_pilot', {
        method: 'POST',
        body: JSON.stringify({ user: preview.user, device, mode: 'push', inboxPushOnly }),
      }),
    )
    assert.equal(response.status, 200)
    const { pilot } = await response.json()
    assert.equal(pilot.inboxPushOnly, inboxPushOnly)
    assert.deepEqual(kv.get('pilot'), { ...initial, inboxPushOnly })
  }
  const cmd = async (n) => {
    const res = await box.fetch(
      new Request('https://mailbox/' + n.name + '?remote=1&id=' + device + '&protocol=16.0', {
        method: 'POST',
        body: encode(n),
      }),
    )
    assert.equal(res.status, 200)
    const bytes = new Uint8Array(await res.arrayBuffer())
    return bytes.length ? decode(bytes) : undefined
  }
  const originalNow = Date.now,
    originalFetch = globalThis.fetch
  let now = Date.parse('2027-02-01T22:00:00Z')
  Date.now = () => now
  const messages = []
  const labels = ['INBOX', 'SENT', 'UNREAD']
  const mime =
    'From: ' + email + '\r\nTo: ' + email + '\r\nSubject: ' + subject + '\r\n\r\nHi\r\nSubject: body line'
  globalThis.fetch = async (url, opts) => {
    const path = new URL(url).pathname.split('/me/')[1]
    if (!path || path === 'labels') return originalFetch(url, opts)
    if (path === 'messages/send' && opts.method === 'POST') {
      messages.push(Buffer.from(JSON.parse(opts.body).raw, 'base64url').toString())
      return Response.json({ id: 'sent' + messages.length })
    }
    if (path === 'messages/sent2/modify' && opts.method === 'POST') {
      assert.deepEqual(JSON.parse(opts.body), { addLabelIds: ['STARRED'] })
      labels.push('STARRED')
      return Response.json({ id: 'sent2', labelIds: labels })
    }
    assert.equal(opts.method, 'GET')
    if (path === 'messages') {
      const list =
        messages.includes(mime) &&
        new URL(url).searchParams.getAll('labelIds').every((l) => labels.includes(l))
          ? [{ id: 'sent2' }]
          : []
      return Response.json({ messages: list, resultSizeEstimate: list.length })
    }
    assert.equal(path, 'messages/sent2')
    return Response.json({
      id: 'sent2',
      labelIds: labels,
      internalDate: String(now),
      sizeEstimate: mime.length,
      raw: Buffer.from(mime).toString('base64url'),
      payload: {
        mimeType: 'text/plain',
        headers: [{ name: 'Subject', value: subject }],
        body: { data: 'SGk' },
      },
    })
  }
  // Node has no Workers FixedLengthStream. Check the streamed size at flush.
  globalThis.FixedLengthStream = class extends TransformStream {
    constructor(length) {
      super({
        transform(chunk, controller) {
          length -= chunk.length
          controller.enqueue(chunk)
        },
        flush() {
          assert.equal(length, 0)
        },
      })
    }
  }
  try {
    await cmd(F('FolderSync', F('SyncKey', 0)))
    const send = (id, raw = mime) => cmd(C('SendMail', C('ClientId', id), C('MIME', raw)))
    await send('other', mime.replace('To: ', 'Cc: another@example.org\r\nTo: '))
    assert(!kv.get('pilot').inboxPushOnly)
    assert(!kv.get('sentProbe7395'))
    const part = (n) => sub(sub(n, 'Collections'), 'Collection')
    const keys = {}
    const sync = async (f, ...ops) => {
      const result = part(
        await cmd(
          A(
            'Sync',
            A('Collections', A('Collection', A('SyncKey', keys[f] ?? 0), A('CollectionId', f), ...ops)),
          ),
        ),
      )
      assert.equal(get(result, 'Status'), '1')
      keys[f] = get(result, 'SyncKey')
      return result
    }
    for (const f of ['2', 'p5']) {
      await sync(f)
      await sync(f, A('GetChanges'))
    }
    const watched = ['2', 'p5']
    const responses = []
    const meta = { device, folders: watched, start: now - 15000, seconds: 600 }
    const listen = () =>
      sockets.push({
        readyState: WebSocket.OPEN,
        deserializeAttachment: () => meta,
        send: (data) => responses.push(JSON.parse(data).fs),
        close() {
          this.readyState = WebSocket.CLOSED
        },
      })
    const ping = async () => {
      const res = await box.fetch(
        new Request('https://mailbox/Ping?remote=1&id=' + device + '&seconds=600&folders=2,p5'),
      )
      assert.equal(res.status, 200)
      const reply = decode(new Uint8Array(await res.arrayBuffer()))
      assert.equal(get(reply, 'Status'), '2')
      return sub(reply, 'Folders').children.map((f) => f.value)
    }
    listen()
    if (inboxOnly) await choose(true)
    const expected = inboxOnly ? ['2'] : watched
    await send('one')
    assert.deepEqual(responses, [expected])
    assert.deepEqual(await ping(), expected)
    assert.deepEqual(kv.get('d:' + device).folders, watched)
    now += 100000
    await send('one')
    assert.equal(messages.length, 2)
    assert.equal(messages[1], mime)
    assert.deepEqual(await ping(), expected)
    // With normal push, let Sent reach the phone before Inbox.
    for (const f of inboxOnly ? watched : ['p5', '2']) {
      if (inboxOnly && f === 'p5') {
        // Only Sent is pending. Opening the push scope should wake a
        // waiting client with that change, without invalidating Inbox.
        listen()
        const state = kv.get('view:p5')
        await choose(false)
        assert.deepEqual(responses, [['2'], ['p5']])
        assert.deepEqual(await ping(), ['p5'])
        await choose(true)
        assert.deepEqual(kv.get('view:p5'), state)
      }
      const previous = keys[f]
      const changes = await sync(f, A('GetChanges'))
      keys[f] = previous
      assert.deepEqual(await sync(f, A('GetChanges')), changes)
      const add = sub(sub(changes, 'Commands'), 'Add')
      const check = (app) => {
        assert.equal(get(app, 'Subject'), subject)
        assert.equal(get(app, 'ThreadTopic'), subject)
        assert.equal(get(app, 'Read'), f === 'p5' ? '1' : '0')
      }
      check(sub(add, 'ApplicationData'))
      const id = A('ServerId', get(add, 'ServerId'))
      const fetched = await sync(f, A('GetChanges', 0), A('Commands', A('Fetch', id)))
      check(sub(sub(sub(fetched, 'Responses'), 'Fetch'), 'ApplicationData'))
      const result = await cmd(
        I(
          'ItemOperations',
          I(
            'Fetch',
            A('CollectionId', f),
            id,
            I('Options', A('MIMESupport', 2), B('BodyPreference', B('Type', 4))),
          ),
        ),
      )
      const props = sub(sub(sub(result, 'Response'), 'Fetch'), 'Properties')
      check(props)
      assert.equal(get(sub(props, 'Body'), 'Data'), mime)
    }
    const events = kv.get('events')
    const notes = events.filter((e) => e.action === 'Ping').map((e) => e.note)
    assert.deepEqual(kv.get('d:' + device).folders, watched)
    assert(!kv.get('sentProbe7395'))
    assert(!events.some((e) => e.action === 'Sent test' || e.note.includes(subject)))
    assert(events.some((e) => e.action === 'Sync' && /Sent .*1 added, 1 shown as read/.test(e.note)))
    if (inboxOnly) {
      assert(notes.some((n) => n.endsWith('signaled Inbox')))
      assert(notes.some((n) => n.endsWith('signaled Sent')))
      assert.equal(events.filter((e) => e.action === 'Push').length, 3)
      assert.equal(kv.get('pilot').inboxPushOnly, true)
    } else {
      assert(notes.some((n) => n.endsWith('signaled Inbox, Sent')))
      assert(!kv.get('pilot').inboxPushOnly)
    }
    assert.deepEqual(labels, ['INBOX', 'SENT', 'UNREAD'])
    const view = (folder) => kv.get('view:' + folder).state.messages.find((m) => m.remote === 'sent2')
    assert.equal(view('2').read, false)
    assert.equal(view('p5').read, true)
    const change = (...ops) =>
      A('Commands', A('Change', A('ServerId', view('p5').id), A('ApplicationData', ...ops)))
    const repeat = await sync('p5', A('GetChanges', 0), change(E('Read', 1)))
    assert(!sub(repeat, 'Responses'))
    const star = await sync('p5', A('GetChanges'), change(E('Read', 1), E('Flag', E('Status', 2))))
    assert(!sub(star, 'Responses'))
    const app = sub(sub(sub(star, 'Commands'), 'Change'), 'ApplicationData')
    assert.equal(get(app, 'Read'), '1')
    assert.equal(get(sub(app, 'Flag'), 'Status'), '2')
    assert.deepEqual(labels, ['INBOX', 'SENT', 'UNREAD', 'STARRED'])
    const refresh = async () => {
      now += 12000
      return sub(await sync('p5', A('GetChanges')), 'Commands')
    }
    assert(!(await refresh()))
    assert(view('p5').sentAsRead)
    if (inboxOnly) {
      // Gmail already has UNREAD, so this is a local display change only.
      const unread = await sync('p5', A('GetChanges'), change(E('Read', 0)))
      assert(!sub(unread, 'Responses'))
      assert.equal(view('p5').read, false)
      assert(!(await refresh()))
    } else {
      labels.splice(labels.indexOf('UNREAD'), 1)
      assert(!(await refresh()))
      labels.push('UNREAD')
      assert.equal(get(sub(sub(await refresh(), 'Change'), 'ApplicationData'), 'Read'), '0')
    }
    assert(!view('p5').sentAsRead)
    keys.p5 = 0
    await sync('p5')
    const reloaded = sub(sub(await sync('p5', A('GetChanges')), 'Commands'), 'Add')
    assert.equal(get(sub(reloaded, 'ApplicationData'), 'Read'), '0')
    console.log(
      inboxOnly
        ? 'PASS Inbox-only push, pending Sent on restore, manual sync, retry and later unread'
        : 'PASS all watched folders, Sent first, one unread copy, no read echo and independent star',
    )
  } finally {
    delete globalThis.FixedLengthStream
    Date.now = originalNow
    globalThis.fetch = originalFetch
  }
}

// A second device or the Gmail web app can create an arrival without a
// relay send receipt. One identical subject across all items is deliberate.
async function sentWindow(email) {
  const original = globalThis.fetch
  const v = newView(email, 'p5')
  const f = { label: 'SENT', id: 'p5' }
  let rows = ['existing']
  const labels = (id) => {
    if (id === 'sentOnly') return ['SENT', 'UNREAD']
    if (id === 'read') return ['INBOX', 'SENT']
    return ['INBOX', 'SENT', 'UNREAD']
  }
  globalThis.fetch = async (url, options) => {
    assert.equal(options.method, 'GET')
    const u = new URL(url)
    const [path, id] = u.pathname.split('/me/')[1].split('/')
    assert.equal(path, 'messages')
    if (id)
      return Response.json({
        id,
        labelIds: labels(id),
        internalDate: String(Date.now()),
        sizeEstimate: 20,
        payload: { mimeType: 'text/plain', headers: [{ name: 'Subject', value: 'Same subject' }] },
      })
    const messages = rows
      .filter((id) => u.searchParams.getAll('labelIds').every((label) => labels(id).includes(label)))
      .map((id) => ({ id }))
    return Response.json({ messages, resultSizeEstimate: messages.length })
  }
  try {
    const fetch = async (id, isAdd, read) => {
      const m = v.state.messages.find((m) => m.remote === id)
      const data = await new Reader(async () => 'mock').content(m, prefs(), email, isAdd)
      assert.equal(get(A('ApplicationData', ...data), 'Read'), String(read))
      return m
    }
    await refreshView('mock', v, f, 12, false, 1)
    await fetch('existing', true, 0)
    rows = ['arrivalA', 'sentOnly', 'read', 'arrivalB', 'existing', 'backfill']
    await refreshView('mock', v, f, 50, false, 2)
    await fetch('backfill', true, 0)
    await fetch('sentOnly', true, 0)
    assert(!(await fetch('read', true, 1)).sentAsRead)
    assert(!(await fetch('arrivalA', false, 0)).sentAsRead)
    assert((await fetch('arrivalA', true, 1)).sentAsRead)
    assert((await fetch('arrivalB', true, 1)).sentAsRead)
    await refreshView('mock', v, f, 50, false, 3)
    await fetch('arrivalA', false, 1)
    await fetch('sentOnly', false, 0)
    assert(!v.state.messages.some((m) => m.newSent))
    console.log('PASS Gmail arrivals without a relay send, initial import, backfill and Sent-only flags')
  } finally {
    globalThis.fetch = original
  }
}
