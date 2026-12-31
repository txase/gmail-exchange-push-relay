import { exerciseBudget } from './search-budget.mjs'
import assert from 'node:assert/strict'
import { page, encode, get, sub, all } from '../src/codec.ts'
import { A, B, E, I } from '../src/mail.ts'
import { findMail, findTerms } from '../src/find.ts'
import { FindCache } from '../src/find-cache.ts'
import { exerciseCache } from './find-cache.mjs'

const F = page(25)
const searchId = '7dc6ffa0-2aa5-43f6-b441-bdda13785428'

export async function exerciseFind({
  request,
  b,
  inbox,
  archive,
  sync,
  keys,
  stats,
  activity,
  recent,
  report,
}) {
  // MS-ASWBXML 2.1.2.1.26 has two reserved tokens before Response.
  for (const [tag, token] of Object.entries({
    Find: 5,
    SearchId: 6,
    MailBoxSearchCriterion: 8,
    FreeText: 11,
    Response: 17,
    Result: 18,
    Properties: 19,
    Preview: 20,
    HasAttachments: 21,
    Total: 22,
    GalSearchCriterion: 25,
    Picture: 34,
  })) {
    assert.deepEqual([...encode(F(tag)).slice(4)], [0, 25, token])
  }
  assert.equal(findTerms('subject: mobile'), 'subject:"mobile"')
  assert.equal(
    findTerms('From:person@example.org AND "saved words"'),
    'from:"person@example.org" "saved words"',
  )
  assert.equal(findTerms('in:anywhere'), undefined)
  assert.equal(findTerms('from:"x" OR'), undefined)
  assert.equal(
    findTerms('subject:plan before:2024-01-01 after:2020/02/29'),
    'subject:"plan" before:2024/01/01 after:2020/02/29',
  )
  assert.equal(findTerms('before:2023-02-29'), undefined)

  const query = (text = 'lighthouse', folder = inbox, range = '0-24', id = searchId) =>
    F(
      'Find',
      F('SearchId', id),
      F(
        'ExecuteSearch',
        F(
          'MailBoxSearchCriterion',
          F(
            'Query',
            A('Class', 'Email'),
            folder ? A('CollectionId', folder) : undefined,
            F('FreeText', text),
          ),
          F('Options', F('Range', range), F('DeepTraversal')),
        ),
      ),
    )
  const run = async (n, protocol = { header: '16.0' }) => {
    const root = await request(n, 200, undefined, undefined, protocol)
    assert.equal(root.page, 25)
    assert.equal(root.name, 'Find')
    assert.equal(get(root, 'Status'), '1')
    const response = sub(root, 'Response')
    assert.equal(sub(response, 'Store').page, 20)
    assert.equal(get(response, 'Store'), 'Mailbox')
    return response
  }
  assert((await b.capabilities()).get('MS-ASProtocolCommands').includes('Search'))
  const before = (await stats()).changes
  const originalKey = keys[inbox]
  let previous
  for (const [text, protocol] of [
    ['lighthouse', { header: '16.0' }],
    ['subject: lighthouse', { compact: 160, code: 23 }],
  ]) {
    const response = await run(query(text), protocol)
    assert.equal(get(response, 'Status'), '1')
    assert.equal(get(response, 'Total'), '1')
    assert.equal(get(response, 'Range'), '0-0')
    assert.equal((await activity()).note, 'Inbox · 1–1 of 1 · 1 older than 30 days · requested 0-24')
    const { find } = await activity()
    assert.equal(find.baseline, 30)
    assert.equal(find.reused, text === 'lighthouse' ? 0 : 1)
    // Fetch checked history for the headers, so only the profile check
    // and the two lists remain on the repeat search.
    assert.equal(find.units, find.reused ? 11 : 30)
    const hit = sub(response, 'Result')
    assert.equal(get(hit, 'CollectionId'), inbox)
    assert.equal(get(hit, 'Class'), 'Email')
    assert.equal(sub(hit, 'ServerId').page, 0)
    const id = get(hit, 'ServerId')
    assert.match(id, /^u[0-9a-f]{24}:1$/)
    if (previous) assert.equal(id, previous)
    previous = id
    const props = sub(hit, 'Properties')
    assert.equal(get(props, 'Subject'), 'lighthouse')
    assert.equal(get(props, 'DateReceived'), '2019-01-13T23:00:00.000Z')
    assert.equal(get(props, 'Read'), '0')
    assert.equal(get(props, 'Preview'), 'Preview only')
    assert.equal(get(props, 'HasAttachments'), '1')
    assert(!sub(props, 'Body'))
    const fetch = (folder) => I('Fetch', I('Store', 'Mailbox'), A('CollectionId', folder), A('ServerId', id))
    const opened = await request(I('ItemOperations', fetch(inbox), fetch(archive)))
    const [good, bad] = all(sub(opened, 'Response'), 'Fetch')
    assert.equal(get(good, 'Status'), '1')
    assert.equal(get(bad, 'Status'), '6')
    const message = sub(good, 'Properties')
    assert.equal(get(sub(message, 'Body'), 'Data'), 'hi')
    const ref = get(sub(sub(message, 'Attachments'), 'Attachment'), 'FileReference')
    const file = await request(I('ItemOperations', I('Fetch', B('FileReference', ref))))
    assert.equal(get(sub(sub(sub(file, 'Response'), 'Fetch'), 'Properties'), 'Data'), 'cGRm')

    const selection = I('Options', I('Schema', E('Subject'), E('Read')))
    const selective = await request(
      I('ItemOperations', I('Fetch', A('CollectionId', inbox), A('ServerId', id), selection)),
    )
    const headers = sub(sub(sub(selective, 'Response'), 'Fetch'), 'Properties')
    assert.deepEqual(
      headers.children.map((c) => c.name),
      ['Subject', 'Read'],
    )
    assert.equal(get(headers, 'Subject'), 'lighthouse')
    const usage = await report()
    assert.equal(usage.headers, 1)
    assert.equal(usage.hits, 1)
    assert.equal(usage.fetched, 2)
    assert.equal(usage.files, 1)
    assert.equal(usage.full, 2)
    assert.equal(usage.repeat, 1)
    assert.doesNotMatch(JSON.stringify(usage), /lighthouse|ancient|private|gmail\.com/i)
    const reply = await sync(inbox, [A('Fetch', A('ServerId', id))])
    assert.equal(get(sub(sub(sub(reply, 'Responses'), 'Fetch'), 'ApplicationData'), 'Subject'), 'lighthouse')
    assert(!sub(reply, 'Commands'))
    const deletion = await sync(inbox, [A('Delete', A('ServerId', id))])
    assert.equal(get(sub(sub(deletion, 'Responses'), 'Delete'), 'Status'), '8')
    assert.equal(keys[inbox], originalKey)
  }
  const empty = await run(query('voidresult'))
  assert.equal(get(empty, 'Total'), '0')
  assert(!sub(empty, 'Result'))
  assert(!sub(empty, 'Range'))
  const changed = await run(query('vanished', inbox, '0-2'))
  assert.equal(get(changed, 'Range'), '0-0')
  assert.equal(get(changed, 'Total'), '2')
  assert.equal(get(sub(sub(changed, 'Result'), 'Properties'), 'Subject'), 'lighthouse')
  const next = await run(query('vanished', inbox, '1-3'))
  assert.equal(get(sub(sub(next, 'Result'), 'Properties'), 'Subject'), 'invoice recent')
  assert.equal(get(next, 'Range'), '1-1')
  assert.equal(get(sub(next, 'Result'), 'ServerId'), recent)
  assert.equal((await report()).synced, 1)
  assert.equal(get(await run(query('wholebox', '', '4-7')), 'Status'), '4')
  const first = await run(query('wholebox', '', '0-3'))
  assert.equal(get(first, 'Range'), '0-3')
  assert.equal(all(first, 'Result').length, 4)
  assert.equal(get(sub(first, 'Result'), 'CollectionId'), inbox)
  const second = await run(query('wholebox', '', '4-7'))
  assert.equal(get(second, 'Status'), '1')
  assert.equal(get(second, 'Total'), get(first, 'Total'))
  assert.notEqual(get(sub(second, 'Result'), 'ServerId'), get(sub(first, 'Result'), 'ServerId'))
  for (const req of [
    query('lighthouse', 'missing'),
    query('in:anywhere'),
    query('foo', inbox, '9-1'),
    F('Find', F('SearchId', searchId), F('ExecuteSearch', F('GalSearchCriterion', F('Query', 'private')))),
  ])
    assert.equal(get(await request(req), 'Status'), '2')
  assert.deepEqual((await stats()).changes, before)
  await request(query('overquota'), 503)
  assert.match((await activity()).note, /Search paused to protect Gmail quota · retry in \d+s/)
  assert.equal((await report()).reason, 'HTTP 403 userRateLimitExceeded')
  await request(query('blocked'), 503)
  assert.equal((await report()).blocked, 1)
  await replayPages(query, inbox)
  await exerciseCache()
  await exerciseBudget()
  console.log(
    'PASS Find via named and compact URLs, old Inbox previews, paging, both fetch paths, attachment, isolation and no writes',
  )
}

// Replay two eager 150-hit searches. Count by Gmail format, independent of
// the field mask, and ensure the terminal probe makes no further API calls.
async function replayPages(query, inbox) {
  const original = globalThis.fetch
  let units = 0,
    tokens = 0
  const cache = new Map()
  cache.put = cache.set
  cache.list = () => cache
  const tree = { folders: [{ id: inbox, label: 'INBOX' }] }
  const previews = new FindCache('100')
  const run = async (text, range, id) => {
    const response = await findMail(
      query(text, inbox, range, id),
      async () => {
        tokens++
        return 'fake'
      },
      tree,
      cache,
      () => {},
      previews,
    )
    assert.equal(get(response.result, 'Status'), '1')
    const page = sub(response.result, 'Response')
    assert.equal(get(page, 'Status'), '1')
    assert.equal(get(page, 'Total'), '150')
    return page
  }
  globalThis.fetch = async (url, req) => {
    const u = new URL(url)
    assert.equal(req.method, 'GET')
    assert.equal(u.hostname, 'gmail.googleapis.com')
    if (u.pathname.endsWith('/profile')) {
      units++
      return Response.json({ historyId: '101' })
    }
    if (u.pathname.endsWith('/messages')) {
      assert.equal(u.searchParams.get('labelIds'), 'INBOX')
      units += 5
      if (u.searchParams.get('q').includes('has:attachment')) return Response.json({ resultSizeEstimate: 0 })
      return Response.json({
        messages: Array.from({ length: Math.min(175, Number(u.searchParams.get('maxResults'))) }, (_, i) => ({
          id: (u.searchParams.get('q').includes('sailing') ? 'a' : 'b') + i,
        })),
        nextPageToken: 'more',
      })
    }
    assert.equal(u.searchParams.get('format'), 'metadata')
    units += 20
    return Response.json({
      id: u.pathname.split('/').at(-1),
      labelIds: ['INBOX'],
      internalDate: '1483228800000',
      payload: { headers: [{ name: 'Subject', value: 'older item' }] },
    })
  }
  try {
    for (const text of ['sailing', 'hiking']) {
      const seen = new Set()
      const cold = []
      for (const i of [0, 12, 36, 60, 84, 108, 132]) {
        const page = await run(text, i + '-' + (i + 24))
        assert.equal(get(page, 'Range'), i + '-' + Math.min(149, i ? i + 23 : 11))
        for (const hit of all(page, 'Result')) {
          seen.add(get(hit, 'ServerId'))
          cold.push(encode(hit))
        }
      }
      assert.equal(seen.size, 150)
      const before = { units, tokens }
      for (const range of ['150-174', '150-149', '154-178']) {
        const page = await run(text, range)
        assert(!sub(page, 'Range'))
        assert(!sub(page, 'Result'))
      }
      assert.deepEqual({ units, tokens }, before)
      if (text !== 'sailing') continue
      // A new SearchId with the same criteria and iPhone's 101-item range.
      // The initial profile check must precede the first metadata reads
      // even when a saved push cursor (100) is behind the live head (101).
      assert.equal(units, 3011)
      const warm = []
      for (const start of [0, 48, 96, 144]) {
        const page = await run(text, start + '-' + (start + 100), 'repeat')
        assert.equal(get(page, 'Range'), start + '-' + Math.min(149, start + 47))
        for (const hit of all(page, 'Result')) warm.push(encode(hit))
      }
      assert.deepEqual(warm, cold)
      assert.equal(units - before.units, 14) // Two lists and four profile checks.
      assert.equal(tokens - before.tokens, 4)
    }
    assert.equal(units, 6035)
    console.log(
      'PASS 150 identical Find hits in 7 cold and 4 warm pages, 14 repeat units and free terminal probes',
    )
  } finally {
    globalThis.fetch = original
  }
}
