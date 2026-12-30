import assert from 'node:assert/strict'
import { page, encode, decode, get, sub } from '../src/codec.ts'
import { A } from '../src/mail.ts'
import { seal } from '../src/google.ts'
import { findTimings, receivedHeader, timingKey } from '../src/find-timing.ts'
import { resetViews } from '../src/pilot.ts'

const F = page(25)

// Hold the first Gmail request open while a second Find reaches the same
// Mailbox. The two arrival times must survive serialization and hibernation.
export async function exerciseTiming({ Mailbox, kv: original, device, preview, vault }) {
  const data = new Map(original.data)
  const kv = {
    get: (k) => structuredClone(data.get(k)),
    put: (k, v) => data.set(k, structuredClone(v)),
    delete: (k) => data.delete(k),
    list: ({ prefix }) => new Map([...data].filter(([k]) => k.startsWith(prefix))),
  }
  kv.put('pilot', { ...preview, stableInbox: true })
  kv.put(
    'tree',
    seal(vault, 'tree:' + kv.get('connection').id, {
      key: '1',
      folders: [{ id: '2', label: 'INBOX', name: 'Inbox', parent: '0', type: 2 }],
    }),
  )
  const fresh = () =>
    new Mailbox({ storage: { kv, setAlarm: async () => {} }, getWebSockets: () => [] }, { VAULT_KEY: vault })
  let box = fresh()
  const originalNow = Date.now,
    originalFetch = globalThis.fetch
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers()
  const base = Date.parse('2027-01-01T10:00:00Z')
  let now = base
  Date.now = () => now
  globalThis.fetch = async (url, options) => {
    const u = new URL(url)
    if (u.origin === 'https://oauth2.googleapis.com')
      return Response.json({ access_token: 'dummy', expires_in: 3600 })
    assert.equal(u.origin, 'https://gmail.googleapis.com')
    assert.equal(options.method, 'GET')
    if (u.pathname.endsWith('/profile')) return Response.json({ historyId: '10' })
    if (u.pathname.endsWith('/messages')) {
      entered.resolve()
      await release.promise
      if (u.searchParams.get('q').includes('has:attachment')) return Response.json({ resultSizeEstimate: 0 })
      return Response.json({ messages: [{ id: 'm1' }, { id: 'm2' }] })
    }
    assert.equal(u.searchParams.get('format'), 'metadata')
    return Response.json({
      id: u.pathname.split('/').at(-1),
      labelIds: ['INBOX'],
      internalDate: '1483228800000',
      payload: { headers: [{ name: 'Subject', value: 'synthetic' }] },
    })
  }
  const send = async (id, text = 'hiddenword', range = '0-0', folder = '2') => {
    const query = F(
      'Query',
      A('Class', 'Email'),
      folder ? A('CollectionId', folder) : undefined,
      F('FreeText', text),
    )
    const search = F('ExecuteSearch', F('MailBoxSearchCriterion', query, F('Options', F('Range', range))))
    const res = await box.fetch(
      new Request('https://mailbox/Find?remote=1&id=' + device + '&protocol=16.0', {
        method: 'POST',
        headers: { [receivedHeader]: String(now - 20) },
        body: encode(F('Find', F('SearchId', id), search)),
      }),
    )
    assert.equal(res.status, 200, JSON.stringify(kv.get('events')?.slice(-1)))
    const result = decode(new Uint8Array(await res.arrayBuffer()))
    assert.equal(get(sub(result, 'Response'), 'Status'), '1')
  }
  try {
    const first = send('private-one')
    await Promise.race([entered.promise, first.then(() => assert.fail('Expected Gmail request'))])
    now += 100
    const second = send('private-two')
    await new Promise((resolve) => setImmediate(resolve))
    now += 700
    release.resolve()
    await Promise.all([first, second])
    const [a, b] = findTimings(kv)
    assert.equal(a.received, base - 20)
    assert.equal(a.first - a.started, 800)
    assert.equal(a.priorUnits, 0)
    assert.equal(a.units, 31) // Profile, two lists and one metadata read.
    assert.equal(b.priorUnits, a.units)
    assert.equal(b.received - a.received, 100)
    assert.equal(b.started - b.queued, 700)
    assert.equal(b.maxWait, 700)
    assert.equal(b.sameId, false)
    assert.equal(b.sameTerms, true)
    assert.equal(b.sameFolder, true)
    now += 50
    await send('private-one', undefined, '1-1')
    const saved = findTimings(kv)
    assert.deepEqual(
      saved.map((r) => r.pages),
      [2, 1],
    )
    assert.equal(saved[0].last, now)
    now += 100
    await send('private-one', undefined, '2-3')
    assert.deepEqual(findTimings(kv), saved)
    box = fresh()
    await send('private-two')
    const repeat = findTimings(kv).at(-1)
    assert(repeat.cached && repeat.sameTerms && repeat.sameFolder && repeat.sameId)
    await send('private-two', 'changedword')
    assert.equal(findTimings(kv).at(-1).sameTerms, false)
    await send('private-two', 'changedword', '0-0', '')
    assert.equal(findTimings(kv).at(-1).sameFolder, false)
    const report = await (
      await box.fetch(
        new Request('https://mailbox/_health', {
          method: 'POST',
          body: JSON.stringify({ device }),
        }),
      )
    ).json()
    assert.deepEqual(report.timings, JSON.parse(JSON.stringify(findTimings(kv))))
    assert.doesNotMatch(JSON.stringify(kv.get(timingKey)), /private-|hiddenword|changedword/)
    assert.doesNotMatch(JSON.stringify(report), /private-|hiddenword|changedword|marker/)
    now += 70000
    await send('private-three')
    await send('private-three')
    assert.equal(findTimings(kv).length, 6)
    assert.equal(findTimings(kv)[0].sameId, undefined)
    assert.equal(findTimings(kv).at(-2).priorUnits, 0)
    now += 86400000
    assert.deepEqual(findTimings(kv), [])
    resetViews(kv)
    assert.equal(kv.get(timingKey), undefined)
    console.log('PASS Find queue timing, interleaved pages, private comparisons and expiry')
  } finally {
    release.resolve()
    globalThis.fetch = originalFetch
    Date.now = originalNow
  }
}
