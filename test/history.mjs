import { F as folderCommand } from '../src/mail.ts'
import assert from 'node:assert/strict'
import { A, B, E, I, P, newClient, newState, sync } from '../src/mail.ts'
import { get, all, sub } from '../src/codec.ts'
import { observe, plan, cutoff, refreshHistory } from '../src/history.ts'
import { phonePull } from './paging.mjs'

const col = (r) => sub(sub(r, 'Collections'), 'Collection')
const rows = (part, tag = 'Add') => all(sub(part, 'Commands'), tag)
const delay = (ms) => new Promise((r) => setTimeout(r, ms))

// Execute at the actual Exchange endpoint against only the local Gmail fixture.
export async function exerciseInbox({ folder, a, owner, stats, origin, notify }) {
  assert.equal(new URL(origin).hostname, 'localhost')
  const box = a.box
  const health = async () => (await owner('health', { box })).fixture.paging
  const request = async (c) => {
    const part = col(await a.request(A('Sync', A('Collections', c))))
    assert.equal(get(part, 'Status'), '1')
    return part
  }
  let key = '0'
  const next = async (filter = 2) => {
    const part = await request(phonePull(folder, key, filter))
    key = get(part, 'SyncKey')
    return part
  }
  const collect = async (part, filter = 2) => {
    let pages = 0
    const result = []
    for (;;) {
      assert(++pages <= 32, 'paging failed to settle')
      assert(rows(part).length <= 2)
      result.push(...(sub(part, 'Commands')?.children ?? []))
      if (!sub(part, 'MoreAvailable')) break
      part = await next(filter)
    }
    return result
  }
  const before = await stats()
  await next()
  const first = await collect(await next())
  assert.equal(first.length, 36)
  const head = await health()
  assert.equal(head.depth, 36)
  assert.equal(head.grants, 0)
  assert.equal(head.filter, 2)
  assert(head.more)
  const prior = key
  assert.equal(rows(await next()).length, 0)
  await delay(180)
  const grant = await next()
  assert.equal(rows(grant).length, 2)
  assert(sub(grant, 'MoreAvailable'))
  const repeat = await request(phonePull(folder, prior))
  assert.equal(get(repeat, 'SyncKey'), key)
  assert.deepEqual(
    rows(repeat).map((x) => get(x, 'ServerId')),
    rows(grant).map((x) => get(x, 'ServerId')),
  )
  const extra = await collect(grant)
  assert.equal(extra.length, 12)
  const ids = [...first, ...extra].map((x) => get(x, 'ServerId'))
  assert.equal(new Set(ids).size, 48)
  assert.equal(new Set([...first, ...extra].map((x) => get(sub(x, 'ApplicationData'), 'Subject'))).size, 48)
  await next()
  await delay(150)
  assert.equal(rows(await next()).length, 0)
  const expanded = await health()
  assert.equal(expanded.grants, 1)
  assert.equal(expanded.depth, 48)
  assert(!JSON.stringify(expanded).includes('more-'))
  const ref = get(sub(sub(sub(extra[0], 'ApplicationData'), 'Attachments'), 'Attachment'), 'FileReference')
  const fetch = await a.request(I('ItemOperations', I('Fetch', B('FileReference', ref))))
  assert.equal(get(sub(sub(sub(fetch, 'Response'), 'Fetch'), 'Properties'), 'Data'), 'cGRm')
  assert.deepEqual((await stats()).changes, before.changes)
  if (notify) {
    // A second paired login on this mailbox starts with its own one-day
    // window, even with the same phone DeviceId. Revoke it independently.
    const other = await owner('issue', { box, label: 'Other phone' })
    await a.request(folderCommand('FolderSync', folderCommand('SyncKey', 0)), 200, other.user, other)
    const second = async (key, status = 200) =>
      col(await a.request(A('Sync', A('Collections', phonePull(folder, key, 1))), status, other.user, other))
    let otherKey = get(await second(0), 'SyncKey')
    const otherIds = new Set()
    for (let i = 0; i < 20; i++) {
      const part = await second(otherKey)
      assert.equal(get(part, 'Status'), '1')
      otherKey = get(part, 'SyncKey')
      for (const x of rows(part)) otherIds.add(get(x, 'ServerId'))
      if (!sub(part, 'MoreAvailable')) break
    }
    assert(otherIds.size > 0 && otherIds.size < 36)
    assert.equal((await health()).filter, 2)
    assert.equal((await health()).depth, 48)
    const outside = await a.request(
      I('ItemOperations', I('Fetch', B('FileReference', ref))),
      200,
      other.user,
      other,
    )
    assert.equal(get(sub(sub(outside, 'Response'), 'Fetch'), 'Status'), '6')
    await owner('revoke', { user: other.user })
    await second(otherKey, 401)
    assert.equal(rows(await next()).length, 0)
    console.log('PASS separate age windows and attachment scope on two logins to one mailbox')
    const waiting = a.request(
      P('Ping', P('HeartbeatInterval', 120), P('Folders', P('Folder', P('Id', folder), P('Class', 'Email')))),
    )
    await delay(150)
    await globalThis.fetch(origin + '/__pagePush')
    await notify()
    assert.equal(get(await waiting, 'Status'), '2')
    const events = await collect(await next())
    assert.equal(events.filter((e) => e.name === 'SoftDelete').length, 1)
    assert(events.some((e) => get(sub(e, 'ApplicationData'), 'Subject') === 'invoice fresh'))
    assert.equal((await health()).depth, 48)
    const pagedId = get(extra[0], 'ServerId')
    const read = async (value) => {
      const ack = await request(
        A(
          'Collection',
          A('SyncKey', key),
          A('CollectionId', folder),
          A('Commands', A('Change', A('ServerId', pagedId), A('ApplicationData', E('Read', value)))),
        ),
      )
      assert.notEqual(get(ack, 'SyncKey'), key)
      key = get(ack, 'SyncKey')
      assert(!sub(ack, 'Responses'))
      assert(!sub(ack, 'Commands'))
      assert(!sub(await next(), 'Commands'))
    }
    await read(0)
    await read(1)
    assert.equal((await stats()).changes.length, before.changes.length + 2)
  }
  const reduced = await collect(await next(1), 1)
  assert(reduced.length > 0 && reduced.every((e) => e.name === 'SoftDelete'))
  const narrow = await health()
  assert.equal(narrow.filter, 1)
  assert.equal(narrow.depth, 36)
  assert.equal(narrow.count, 48 - reduced.length)
  assert(!narrow.more)
  await next(1)
  await delay(170)
  assert.equal(rows(await next(1)).length, 0)
  assert.equal((await health()).grants, 0)
  assert.equal((await stats()).changes.length, before.changes.length + (notify ? 2 : 0))
  console.log(
    'PASS ' +
      (notify ? 'Standard Inbox' : 'Trial Inbox') +
      ' · 36 initial, 12 more, same-key retry, cooldown, attachment, age reduction and end of range',
  )
}

// Replay all 39 grants in simulated time without any external requests.
export async function historyLimits() {
  const s = { ...newState(), mailbox: 'local@example.org' }
  const client = newClient(),
    pending = new Map()
  const ids = Array.from({ length: 540 }, (_, i) => 'id-' + i)
  const previous = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (url, options) => {
    assert.equal(options.method, 'GET')
    const p = new URL(url).searchParams
    const max = Number(p.get('maxResults'))
    assert(max <= 500)
    const flags = p.getAll('labelIds')
    assert(flags.includes('INBOX'))
    const chosen = flags.includes('UNREAD') ? ['id-460', 'id-25'] : ids
    calls++
    return Response.json({ messages: chosen.slice(0, max).map((id) => ({ id })) })
  }
  try {
    const now = Date.UTC(2024, 2, 31, 9, 45)
    assert.equal(cutoff(0, now), '')
    for (const [filter, days] of [
      [1, 1],
      [2, 3],
      [3, 7],
      [4, 14],
      [5, 31],
    ])
      assert.equal(cutoff(filter, now), 'after:' + (now / 1000 - days * 86400))
    const tick = async (at, kind = 'sync') => {
      const key = client.keys['2'] ?? 0
      const c = phonePull('2', key, 0)
      const req = A('Sync', A('Collections', c))
      if (kind === 'multi') sub(req, 'Collections').children.push(phonePull('p5', 1, 0))
      if (kind === 'write') c.children.push(A('Commands'))
      const granted = plan(s, client, req, c, observe(pending, 'device', at))
      if (granted || !s.history.updated) await refreshHistory('mock', s, true, 0)
      return col(sync(A('Sync', A('Collections', c)), s, client, () => A('ApplicationData')))
    }
    await tick(0)
    const seen = new Set()
    async function drain(at) {
      let part
      do {
        part = await tick(at)
        for (const row of rows(part)) {
          const id = get(row, 'ServerId')
          assert(!seen.has(id))
          seen.add(id)
        }
      } while (sub(part, 'MoreAvailable'))
    }
    await drain(100)
    assert.equal(seen.size, 37) // one extra older unread, one overlapping
    const count = calls
    await tick(2000)
    observe(pending, 'device', 2100)
    await tick(2200)
    await tick(2400, 'multi')
    await tick(2600)
    await tick(2800, 'write')
    await tick(3000)
    await tick(3510)
    assert.equal(calls, count)
    for (let i = 1; i <= 39; i++) {
      const at = 4000 + i * 4000
      await tick(at)
      await drain(at + 210)
      assert.equal(s.history.depth, Math.min(36 + i * 12, 500))
      assert.equal(s.history.grants, i)
    }
    assert.equal(seen.size, 500)
    assert.equal(s.messages.length, 500)
    assert.equal(s.messages.filter((m) => !m.read).length, 2)
    assert.equal(s.history.more, false)
    const end = calls
    await tick(190000)
    await tick(190200)
    assert.equal(calls, end)
    assert.equal(s.history.grants, 39)
    console.log(
      'PASS 500-item cap, final 8-item window increase, older unread deduplication, no idle expansion, all age cutoffs',
    )
  } finally {
    globalThis.fetch = previous
  }
}
