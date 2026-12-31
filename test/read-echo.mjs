// Use the in-memory Mailbox in transition.mjs. The origin and Sent view
// share a single Gmail message but have different ActiveSync IDs.
import assert from 'node:assert/strict'
import { A, E, add, confirmRead, newClient, newState, remove, sync as render } from '../src/mail.ts'
import { get, sub, all } from '../src/codec.ts'
import { pendingView, knownReads } from '../src/session.ts'
import { fakeGmail } from './pilot-google.ts'

const mark = (id, flag) =>
  A('Commands', A('Change', A('ServerId', id), A('ApplicationData', E('Read', flag))))

export async function readRoundTrip({ kv, box, sync, part, control }) {
  const original = new Map(kv.data)
  const capture = globalThis.fetch
  const inbox = '2',
    sent = 'p5'
  const id = 'recent'
  const view = (f) => kv.get('view:' + f)
  const current = (f) => view(f)?.client.keys[f] ?? 0
  const check = async (f, key = current(f), ...ops) => {
    const result = part(await sync(f, key, ...ops))
    assert.equal(get(result, 'Status'), '1')
    return result
  }
  const remote = 'messages/' + id + '/modify'
  const web = async (body) => {
    const url = new URL('https://gmail.googleapis.com/gmail/v1/users/me/' + remote)
    const req = new Request(url, { method: 'POST', body: JSON.stringify(body) })
    return (await (await fakeGmail(remote, req, url)).json()).labelIds
  }
  let history = 650,
    writes = 0,
    row
  const notify = async (change) => {
    row = change
    const r = await box.fetch(
      new Request('https://mailbox/_notify', {
        method: 'POST',
        body: JSON.stringify({ history: String(++history) }),
      }),
    )
    assert.equal(r.status, 200)
  }
  globalThis.fetch = async (url, opts) => {
    const u = new URL(url)
    if (u.pathname.endsWith('/me/history')) return Response.json({ history: [row] })
    if (u.pathname.endsWith('/me/' + remote) && opts.method === 'POST') {
      writes++
      return fakeGmail(remote, new Request(url, opts), u)
    }
    return capture(url, opts)
  }
  try {
    kv.put('history', String(history))
    kv.put('health', { ...kv.get('health'), includeOlder: true })
    const labelIds = await web({ addLabelIds: ['SENT'] })
    await notify({ labelsAdded: [{ message: { id, labelIds }, labelIds: ['SENT'] }] })
    await check(inbox)
    await check(sent, 0)
    await check(sent)
    const local = (f) => view(f).state.messages.find((m) => m.remote === id).id
    const item = local(inbox)
    const start = current(inbox)
    const upload = () => check(inbox, start, A('GetChanges', 0), mark(item, 1))
    const ack = await upload()
    assert.notEqual(get(ack, 'SyncKey'), String(start))
    assert(!sub(ack, 'Responses') && !sub(ack, 'Commands'))
    assert(!pendingView(kv, inbox))
    assert(pendingView(kv, sent))
    assert.deepEqual(await upload(), ack)
    assert.equal(writes, 1)
    const event = (labels) => [{ message: { id, labelIds: labels }, labelIds: ['UNREAD'] }]
    await notify({ labelsRemoved: event(labelIds.filter((l) => l !== 'UNREAD')) })
    assert(!pendingView(kv, inbox))
    const older = view(inbox)
    older.state.history.extra = [older.state.messages.find((m) => m.id === item).created]
    assert(!knownReads(older, new Map([[id, true]]), true))
    assert(!knownReads(view(inbox), new Map([[id, false]]), true))
    assert(
      !knownReads(
        view(inbox),
        new Map([
          [id, true],
          ['second', true],
        ]),
        true,
      ),
    )
    const seen = sub(sub(await check(sent), 'Commands'), 'Change')
    assert.equal(get(seen, 'ServerId'), local(sent))
    assert.equal(get(sub(seen, 'ApplicationData'), 'Read'), '1')
    assert(!sub(await check(sent), 'Commands'))
    assert((await control('health')).events.some((e) => e.note.includes('Inbox · no read echo')))
    // A genuine reversal must reach both folders, even immediately.
    await notify({ labelsAdded: event(await web({ addLabelIds: ['UNREAD'] })) })
    for (const f of [inbox, sent]) {
      assert(pendingView(kv, f))
      const update = sub(sub(await check(f), 'Commands'), 'Change')
      assert.equal(get(update, 'ServerId'), local(f))
      assert.equal(get(sub(update, 'ApplicationData'), 'Read'), '0')
    }
    assert.equal(writes, 1)
    const sentRead = await check(sent, current(sent), mark(local(sent), 1))
    assert(!sub(sentRead, 'Commands') && !sub(sentRead, 'Responses'))
    assert(!pendingView(kv, sent))
    assert(pendingView(kv, inbox))
    const reflected = sub(sub(await check(inbox), 'Commands'), 'Change')
    assert.equal(get(sub(reflected, 'ApplicationData'), 'Read'), '1')
    assert.equal(writes, 2)
    console.log('PASS read upload, lost reply, matching push, Sent delivery and independent Gmail reversal')
  } finally {
    await web({ addLabelIds: ['UNREAD'], removeLabelIds: ['SENT'] })
    globalThis.fetch = capture
    kv.data.clear()
    for (const [k, v] of original) kv.put(k, v)
  }
}

function queuedReads() {
  const f = '2'
  const state = { ...newState(), mailbox: 'test@example.org', view: f, history: {} }
  const client = newClient()
  const issue = (key, ...ops) => {
    const cmd = A(
      'Sync',
      A('Collections', A('Collection', A('CollectionId', f), A('SyncKey', key), A('WindowSize', 1), ...ops)),
    )
    const r = render(cmd, state, client, (m) => A('ApplicationData', E('Read', m.read ? 1 : 0)))
    return sub(sub(r, 'Collections'), 'Collection')
  }
  const draft = { subject: '', body: '', file: 'none' }
  const m = add(state, draft)
  issue(0)
  const first = get(issue(1), 'SyncKey')
  const older = add(state, draft)
  const next = add(state, draft)
  m.read = true
  m.rev = ++state.rev
  confirmRead(client, m, Number(first))
  const ack = issue(first, A('GetChanges', 0), mark(m.id, 1))
  assert.equal(get(ack, 'SyncKey'), first)
  assert(!sub(ack, 'Commands') && !sub(ack, 'Responses'))
  const a = issue(first)
  assert.equal(get(sub(sub(a, 'Commands'), 'Add'), 'ServerId'), older.id)
  assert(sub(a, 'MoreAvailable'))
  const b = issue(get(a, 'SyncKey'))
  assert.equal(get(sub(sub(b, 'Commands'), 'Add'), 'ServerId'), next.id)
  assert(!sub(b, 'MoreAvailable'))
  assert.equal(get(b, 'SyncKey'), String(m.rev))
  assert.deepEqual(issue(get(a, 'SyncKey')), b)
  const key = get(b, 'SyncKey')
  // A simultaneous star still needs a Flag update. A newer revision
  // invalidates the confirmation, including before the next download.
  m.read = false
  m.starred = true
  m.rev = ++state.rev
  confirmRead(client, m, Number(key), true)
  const flags = sub(sub(sub(issue(key), 'Commands'), 'Change'), 'ApplicationData')
  assert.deepEqual(
    flags.children.map((c) => c.name),
    ['Flag'],
  )
  const last = m.rev
  m.read = true
  m.rev = ++state.rev
  confirmRead(client, m, last)
  m.read = false
  m.rev = ++state.rev
  assert.equal(get(sub(sub(sub(issue(last), 'Commands'), 'Change'), 'ApplicationData'), 'Read'), '0')
  const base = m.rev
  m.rev = ++state.rev
  confirmRead(client, m, base)
  remove(state, m)
  assert.equal(get(sub(sub(issue(base), 'Commands'), 'SoftDelete'), 'ServerId'), m.id)
  issue(0)
  assert.equal(client.readAcks, undefined)
  assert.equal(all(sub(issue(1), 'Commands'), 'Add').length, 1)
  console.log(
    'PASS unrelated pending pages, flags, revisions, removals and initialization survive read confirmations',
  )
}
queuedReads()
