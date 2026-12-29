// Runs only inside the in-memory Mailbox process in transition.mjs.
// Two iOS moves, followed by two distinct changes from the Gmail web UI.
import assert from 'node:assert/strict'
import { M } from '../src/mail.ts'
import { get, sub, all } from '../src/codec.ts'
import { fakeGmail } from './pilot-google.ts'

const path = 'messages/second/modify'
async function web(payload) {
  const url = new URL('https://gmail.googleapis.com/gmail/v1/users/me/' + path)
  const r = await fakeGmail(path, new Request(url, { method: 'POST', body: JSON.stringify(payload) }), url)
  return (await r.json()).labelIds
}
export async function labelRoundTrip({ kv, box, send, sync, part, control, oldFolders, readId, inboxKey }) {
  const id = (name) =>
    get(
      all(sub(oldFolders, 'Changes'), 'Add').find((n) => get(n, 'DisplayName') === name),
      'ServerId',
    )
  const a = id('Projects'),
    b = id('Trips')
  assert(a && b && a !== b)
  const inbox = '2'
  const view = (f) => kv.get('view:' + f)
  const next = (f) => view(f)?.client.keys[f] ?? 0
  const refresh = async (f, k = next(f), ...opts) => {
    const result = part(await sync(f, k, ...opts))
    assert.equal(get(result, 'Status'), '1')
    return sub(result, 'Commands')?.children ?? []
  }
  const move = async (id, src, dst) => {
    const m = sub(
      await send(
        'MoveItems',
        M('MoveItems', M('Move', M('SrcMsgId', id), M('SrcFldId', src), M('DstFldId', dst))),
      ),
      'Response',
    )
    assert.equal(get(m, 'Status'), '3')
    return get(m, 'DstMsgId')
  }
  const initial = new Map([...kv.data.entries()].map(([k, v]) => [k, structuredClone(v)]))
  const capture = globalThis.fetch
  let latest,
    history = 710,
    writes = 0,
    extra = 0
  const names = await control('label-names')
  const code = Object.keys(names).find((k) => names[k] === 'Home/Trips')
  assert(code)
  globalThis.fetch = async (url, opts) => {
    const u = new URL(url)
    if (u.origin === 'https://gmail.googleapis.com' && u.pathname.endsWith('/me/history')) {
      assert.equal(opts.method, 'GET')
      return Response.json({ historyId: String(history), history: [latest] })
    }
    if (
      u.origin === 'https://gmail.googleapis.com' &&
      u.pathname.endsWith('/me/' + path) &&
      opts.method === 'POST'
    ) {
      writes++
      return fakeGmail(path, new Request(url, opts), u)
    }
    if (extra && u.origin === 'https://gmail.googleapis.com' && opts.method === 'GET') {
      if (u.pathname.endsWith('/me/messages') && u.searchParams.getAll('labelIds').join() === 'Label_3') {
        const list = await (await capture(url, opts)).json()
        for (let i = 0; i < extra; i++) list.messages.push({ id: 'older-' + i })
        return Response.json({ ...list, resultSizeEstimate: list.messages.length })
      }
      if (u.pathname.includes('/me/messages/older-')) {
        const id = u.pathname.split('/').at(-1)
        return Response.json({
          id,
          labelIds: ['Label_3'],
          sizeEstimate: 8,
          internalDate: '1698500000000',
          payload: { headers: [{ name: 'Subject', value: id }] },
        })
      }
    }
    return capture(url, opts)
  }
  const change = async (labels, added) => {
    const labelIds = await web(added ? { addLabelIds: labels } : { removeLabelIds: labels })
    latest = {
      [added ? 'labelsAdded' : 'labelsRemoved']: [{ message: { id: 'second', labelIds }, labelIds: labels }],
    }
    const r = await box.fetch(
      new Request('https://mailbox/_notify', {
        method: 'POST',
        body: JSON.stringify({ history: String(++history) }),
      }),
    )
    assert.equal(r.status, 200)
    assert.equal(kv.get('history'), String(history))
    return labelIds
  }
  const removed = (changes, id) =>
    changes.some((c) => ['Delete', 'SoftDelete'].includes(c.name) && get(c, 'ServerId') === id)
  try {
    for (const scenario of ['after sync', 'before first page', 'during paging', 'legacy']) {
      extra = scenario === 'during paging' ? 11 : 0
      kv.data.clear()
      for (const [k, v] of initial) kv.put(k, v)
      kv.put('pilot', { ...kv.get('pilot'), organize: true })
      kv.put('history', String(history))
      writes = 0
      assert.equal(next(inbox), Number(inboxKey))
      await refresh(a, 0)
      await refresh(a)
      if (!extra) {
        await refresh(b, 0)
        assert.equal((await refresh(b)).length, 0)
      }
      const inA = await move(readId, inbox, a)
      await refresh(a)
      assert(removed(await refresh(inbox), readId))
      const inB = await move(inA, a, b)
      assert(removed(await refresh(a), inA))
      if (extra) {
        const init = await refresh(b, 0)
        assert.equal(init.length, 0)
        const page = part(await sync(b, 1))
        assert(sub(page, 'MoreAvailable'))
        assert.equal(all(sub(page, 'Commands'), 'Add').length, 2)
      }
      if (scenario === 'after sync') await refresh(b)
      assert.deepEqual(await change(['INBOX'], true), ['Label_3', 'INBOX'])
      const back = await refresh(inbox)
      const newInboxId = get(
        back.find((c) => c.name === 'Add'),
        'ServerId',
      )
      assert(newInboxId && newInboxId !== readId)
      assert(view(b).state.messages.some((m) => m.id === inB))
      assert.deepEqual(await change(['Label_3'], false), ['INBOX'])
      const ping = await send('Ping', undefined, '&seconds=600&folders=' + b)
      assert.equal(get(sub(ping, 'Folders'), 'Folder'), b)
      assert.equal(kv.get('events')[0].note, 'Changes waiting · immediate reply · signaled 1 other')
      if (scenario === 'legacy') {
        // Recreate the pre-upgrade records. The first response advanced
        // over a deletion that was absent from the initial snapshot.
        const old = view(b)
        old.client.labelMoves = []
        kv.put('view:' + b, old)
        assert.deepEqual(await refresh(b, 1), [])
        const skipped = view(b)
        assert.equal(skipped.client.keys[b], skipped.state.deleted.at(-1).rev)
        delete skipped.client.labelMoves
        kv.put('view:' + b, skipped)
      }
      const removals = []
      for (let page = 0; page < 12; page++) {
        const key = next(b)
        const response = part(await sync(b, key))
        const changes = sub(response, 'Commands')?.children ?? []
        if (removed(changes, inB)) {
          assert(removed(await refresh(b, key), inB), 'Lost response must be replayable')
          removals.push(...changes.filter((c) => get(c, 'ServerId') === inB))
        }
        if (!sub(response, 'MoreAvailable')) break
      }
      assert.deepEqual(
        removals.map((c) => c.name),
        ['SoftDelete'],
        scenario,
      )
      assert.deepEqual(await refresh(b), [])
      assert.deepEqual(view(b).client.labelMoves, [])
      const log = (await control('health')).events
      assert(log.some((e) => e.action === 'Sync' && e.note.includes(code) && e.note.includes('1 removed')))
      assert(!JSON.stringify(log).includes('Trips'))
      console.log('PASS Gmail label removal ' + scenario + ', exactly one removal with the move ID')
      assert.deepEqual(await refresh(inbox), [])
      assert(view(inbox).state.messages.some((m) => m.id === newInboxId && m.read))
      assert.equal(view(b).state.messages.length, extra)
      assert.equal(writes, 2)
      assert.equal((await control('health')).backup.count, 29)
    }
  } finally {
    globalThis.fetch = capture
  }
  console.log(
    'PASS two label moves, Gmail Inbox return, separate label removal, Ping, retry and unchanged read state',
  )
}
