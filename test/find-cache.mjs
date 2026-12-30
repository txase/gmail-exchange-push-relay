import assert from 'node:assert/strict'
import { page, encode, all, get, sub } from '../src/codec.ts'
import { A } from '../src/mail.ts'
import { Reader } from '../src/inbox.ts'
import { FindCache } from '../src/find-cache.ts'
import { findMail } from '../src/find.ts'

const F = page(25)
const tree = { folders: [{ id: '2', label: 'INBOX' }] }
const query = (key, start, count) =>
  F(
    'Find',
    F('SearchId', key),
    F(
      'ExecuteSearch',
      F(
        'MailBoxSearchCriterion',
        F('Query', A('Class', 'Email'), A('CollectionId', '2'), F('FreeText', 'privatequery')),
        F('Options', F('Range', start + '-' + (start + count - 1))),
      ),
    ),
  )

export async function exerciseCache() {
  const original = globalThis.fetch
  const durable = new Map()
  durable.put = (key, v) => durable.set(key, structuredClone(v))
  durable.list = () => durable
  let memory = new FindCache('10'),
    head = 10,
    change,
    failure,
    grouping = 4,
    size = 100,
    cost = 0
  let read = new Set(),
    moved = new Set(),
    missing = new Set()
  const thread = (i) => {
    if (grouping === 'mixed') return i < 3 ? 'thread-0' : 'singleton-' + i
    return 'thread-' + Math.floor(i / grouping)
  }
  const rows = () => Array.from({ length: size }, (_, i) => ({ id: 'm' + i, threadId: thread(i) }))
  function metadata(id) {
    return {
      id,
      labelIds: moved.has(id) ? ['TRASH'] : read.has(id) ? ['INBOX'] : ['INBOX', 'UNREAD'],
      internalDate: '1546300800000',
      snippet: 'private snippet ' + id,
      payload: {
        headers: [
          { name: 'Subject', value: 'private subject ' + id },
          { name: 'From', value: 'private@example.org' },
          { name: 'To', value: 'test@example.org' },
          { name: 'Cc', value: 'cc@example.org' },
        ],
      },
    }
  }
  globalThis.fetch = async (url, req) => {
    const u = new URL(url),
      q = u.searchParams,
      path = u.pathname.split('/me/')[1]
    assert.equal(req.method, 'GET')
    if (path === 'profile') {
      cost++
      assert.equal(q.get('fields'), 'historyId')
      return Response.json({ historyId: String(head) })
    }
    if (path === 'history') {
      cost += 2
      assert(!q.has('labelId'))
      assert(q.get('fields').includes('messagesDeleted(message(id))'))
      if (change === 'expired') return new Response(null, { status: 404 })
      return Response.json({ historyId: String(head), ...change })
    }
    if (path === 'messages') {
      cost += 5
      assert.equal(q.get('labelIds'), 'INBOX')
      if (q.get('q').includes('has:attachment')) return Response.json({ messages: [{ id: 'm1' }] })
      assert.equal(q.get('q'), '"privatequery"')
      assert.match(q.get('fields'), /threadId/)
      return Response.json({ messages: rows(), nextPageToken: 'next' })
    }
    const [type, id] = path.split('/')
    if (q.get('format') === 'full') return Response.json({ ...metadata(id), historyId: String(head) })
    assert.equal(q.get('format'), 'metadata')
    assert.deepEqual(q.getAll('metadataHeaders'), ['Subject', 'From', 'To', 'Cc', 'Date', 'Reply-To'])
    if (type === 'threads') {
      cost += 40
      assert(!q.get('fields').includes('body'))
      if (failure === 'empty') return Response.json({ id, messages: [] })
      if (failure === 'large') return Response.json({ id, messages: [], padding: 'x'.repeat(300000) })
      if (failure === 'quota') return new Response(null, { status: 429 })
      const matches = rows()
        .filter((m) => m.threadId === id)
        .map((m) => metadata(m.id))
        .reverse()
      if (failure === 'missing') delete matches[0].payload
      return Response.json({ id, messages: [metadata('unrelated'), ...matches] })
    }
    assert.equal(type, 'messages')
    cost += 20
    if (missing.has(id)) return new Response(null, { status: 404 })
    return Response.json(metadata(id))
  }
  async function request(id, start = 0, count = 4) {
    const r = await findMail(
      query(id, start, count),
      async () => 'fake',
      tree,
      durable,
      () => {},
      memory,
    )
    const data = sub(r.result, 'Response')
    assert.equal(get(data, 'Status'), '1')
    const props = all(data, 'Result').map((hit) => sub(hit, 'Properties'))
    return { ...r, props }
  }
  async function scan(id) {
    const before = cost,
      pages = []
    for (let i = 0; i < 100; i += 4) {
      const { result, props } = await request(id, i)
      assert.equal(props.length, 4)
      assert.deepEqual(
        props.map((p) => get(p, 'Subject')),
        Array.from({ length: 4 }, (_, j) => 'private subject m' + (i + j)),
      )
      if (!i) assert.equal(get(props[1], 'HasAttachments'), '1')
      pages.push(encode(result))
    }
    const { usage } = await request(id, 100)
    assert.equal(usage.units, cost - before)
    assert.equal(usage.baseline, 2010)
    return { pages, usage }
  }
  try {
    grouping = 1
    const single = await scan('group')
    assert.equal(single.usage.units, 2011)
    // A change beyond the first 12 invalidates the wider page. Do not
    // retrieve the affected preview until Mail requests its position.
    head++
    read.add('m20')
    change = { history: [{ id: String(head), labelsRemoved: [{ message: { id: 'm20' } }] }] }
    const partial = await request('wide', 0, 101)
    assert.equal(partial.props.length, 12)
    assert.equal(partial.usage.reused, 12)
    assert.equal(partial.usage.units, 13)
    const mixed = await request('wide', 12, 101)
    assert.equal(mixed.props.length, 24)
    assert.equal(get(mixed.props[8], 'Read'), '1')
    assert.equal(mixed.usage.units, 34)
    const narrow = await request('wide', 24, 19)
    assert.equal(narrow.props.length, 19)
    assert.equal(narrow.usage.units, 35)
    head++
    change = { nextPageToken: 'incomplete' }
    const invalidated = await request('incomplete', 0, 101)
    assert.equal(invalidated.props.length, 12)
    assert.equal(invalidated.usage.reused, 0)
    assert.equal(invalidated.usage.units, 253)
    read.clear()
    head = 10
    change = undefined
    grouping = 4
    durable.clear()
    memory = new FindCache('10')
    const grouped = await scan('group')
    assert.deepEqual(grouped.pages, single.pages)
    assert.deepEqual(grouped.usage, { units: 1011, baseline: 2010, threads: 25, reused: 0, fallbacks: 0 })
    const repeated = await scan('repeat')
    assert.equal(repeated.usage.units, 35)
    assert.equal(repeated.usage.reused, 100)
    read.add('m1')
    head++
    change = { history: [{ id: String(head), labelsRemoved: [{ message: { id: 'm1' } }] }] }
    const updated = await request('update')
    assert.equal(get(updated.props[1], 'Read'), '1')
    assert.equal(updated.usage.reused, 3)
    assert.equal(updated.usage.units, 33)
    assert.equal((await request('update', 4)).usage.units, 34)
    // Different conversations must not inject an unmatched sibling into the cache.
    assert(!JSON.stringify([...durable]).match(/private|thread-|unrelated|snippet|subject|example\.org/))
    grouping = 8
    memory = new FindCache('11')
    const first = await request('changed')
    assert.equal(first.usage.threads, 1)
    head++
    moved.add('m4')
    missing.add('m6')
    change = {
      history: [
        {
          id: String(head),
          labelsAdded: [{ message: { id: 'm4' } }],
          messagesDeleted: [{ message: { id: 'm6' } }],
        },
      ],
    }
    const second = await request('changed', 4)
    assert.deepEqual(
      second.props.map((p) => get(p, 'Subject')),
      ['private subject m5', 'private subject m7'],
    )
    assert.equal(second.usage.reused, 2)
    moved.clear()
    missing.clear()
    memory = new FindCache('12')
    await request('cold')
    memory = new FindCache('12')
    const afterSleep = await request('cold', 4)
    assert.equal(afterSleep.usage.reused, 0)
    assert.equal(afterSleep.usage.units, 132)
    await request('prime')
    for (const delta of [
      'expired',
      { nextPageToken: 'more' },
      { history: [{ id: '15', labelsRemoved: [{}] }] },
    ]) {
      head++
      change = delta
      const r = await request('expired' + head)
      assert.equal(r.usage.reused, 0)
      assert.equal(r.usage.units, 53)
    }
    grouping = 4
    for (const reason of ['missing', 'large']) {
      memory = new FindCache(String(head))
      failure = reason
      const r = await request(reason)
      assert.equal(r.props.length, 4)
      assert.equal(r.usage.fallbacks, reason === 'missing' ? 1 : 4)
      assert.equal(r.usage.units, reason === 'missing' ? 71 : 131)
    }
    memory = new FindCache(String(head))
    failure = 'quota'
    const before = cost
    await assert.rejects(request('failure'), /Gmail rate or quota limit/)
    assert.equal(cost - before, 51)
    // One thread, nine independent messages and a missing thread
    // member. Verify overlap without depending on wall-clock timing.
    grouping = 'mixed'
    failure = 'missing'
    memory = new FindCache()
    const serve = globalThis.fetch
    let peak = 0,
      overlap = false,
      checked = false
    const active = new Set()
    globalThis.fetch = async (url, req) => {
      const u = new URL(url)
      const path = u.pathname.split('/me/')[1]
      const op = u.searchParams.get('q')?.includes('has:attachment') ? 'files' : path
      assert(!active.has(op))
      active.add(op)
      peak = Math.max(peak, active.size)
      if (active.has('files') && active.has('profile')) checked = true
      if (active.has('threads/thread-0') && active.has('messages/m3')) overlap = true
      if (op === 'messages/m2') assert(!active.has('threads/thread-0'))
      try {
        await new Promise((resolve) => setImmediate(resolve))
        return await serve(url, req)
      } finally {
        active.delete(op)
      }
    }
    const shared = await request('shared', 0, 101)
    assert.equal(shared.props.length, 12)
    assert.equal(shared.usage.fallbacks, 1)
    assert.equal(shared.usage.units, 251)
    assert.equal(get(shared.props[1], 'HasAttachments'), '1')
    assert.equal(get(shared.props[2], 'Subject'), 'private subject m2')
    assert(checked && overlap)
    const next = await request('shared', 12, 101)
    assert.equal(next.props.length, 24)
    assert.equal(peak, 5)
    assert.equal(active.size, 0)
    // With an existing cache but no matching rows, attachment listing
    // shares the metadata pool. A failure must drain any in-flight reads.
    failure = undefined
    memory = new FindCache('10')
    memory.seed('other', { date: '2026-01-01', labels: ['INBOX'] })
    const delayed = globalThis.fetch
    let dispatched = 0
    globalThis.fetch = async (url, req) => {
      if (new URL(url).searchParams.get('q')?.includes('has:attachment'))
        return new Response(null, { status: 429 })
      if (!url.includes('/messages?')) dispatched++
      return delayed(url, req)
    }
    await assert.rejects(request('file-error', 0, 101), /Check attachments.*Gmail rate or quota limit/)
    assert.equal(dispatched, 4)
    assert.equal(active.size, 0)
    globalThis.fetch = serve
    // At three hits per thread, even a full page of empty threads
    // needs only eight thread reads plus 24 single-message fallbacks.
    grouping = 3
    failure = 'empty'
    memory = new FindCache()
    const initial = await request('empty-threads', 0, 101)
    const expanded = await request('empty-threads', 12, 101)
    assert.equal(expanded.props.length, 24)
    assert.equal(expanded.usage.threads - initial.usage.threads, 8)
    assert.equal(expanded.usage.fallbacks - initial.usage.fallbacks, 24)
    assert.equal(expanded.usage.units - initial.usage.units, 8 * 40 + 24 * 20)
    failure = undefined
    grouping = 4
    size = 1
    memory = new FindCache()
    const reader = new Reader(async () => 'token', false, memory.seed)
    await reader.full({ remote: 'm0', label: 'INBOX' })
    const seeded = await request('seed')
    assert.equal(seeded.usage.units, 11)
    assert.equal(seeded.usage.reused, 1)
    memory = new FindCache()
    const isolated = await request('separate')
    assert.equal(isolated.usage.reused, 0)
    assert.equal(isolated.usage.units, 31)
    const now = Date.now
    try {
      Date.now = () => now() + 301000
      const expired = await request('expired-preview')
      assert.equal(expired.usage.reused, 0)
      assert.equal(expired.usage.units, 31)
    } finally {
      Date.now = now
    }
    await request('fill')
    for (let i = 1; i <= 200; i++) memory.seed('extra' + i, { date: '2026-01-01', labels: ['INBOX'] })
    assert.equal((await request('evicted')).usage.reused, 0)
    console.log(
      'PASS Find thread isolation, wire parity, quota, Sync reuse, history invalidation, hibernation and fallback',
    )
  } finally {
    globalThis.fetch = original
  }
}
