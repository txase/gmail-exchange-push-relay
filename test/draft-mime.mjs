// Run in a separate Node process with only synthetic messages and an
// in-memory transport. Exercise both WBXML strings and opaque Data bytes.
import assert from 'node:assert/strict'
import { A, B, sync } from '../src/mail.ts'
import { encode, decode, get, sub } from '../src/codec.ts'
import { view, insert, delivered, refreshView, draftFolder as f } from '../src/folders.ts'
import { blockedDraftDelete, comparisonKey, recordDraftSave } from '../src/draft-status.ts'
import { C, DraftFailure, SendFailure, saveDraft, submit } from '../src/submit.ts'

const kv = new Map()
kv.list = () => kv
kv.put = kv.set
let lookups = 0
const ctx = {
  store: { kv, sync: async () => {} },
  email: 'one@example.org',
  active: () => true,
  device: 'test',
  token: async () => {
    lookups++
    return 'stub'
  },
}
const writes = []
globalThis.fetch = async (url, options) => {
  assert.equal(new URL(url).pathname, '/gmail/v1/users/me/drafts')
  assert.equal(options.method, 'POST')
  writes.push(Buffer.from(JSON.parse(options.body).message.raw, 'base64url'))
  return Response.json({ id: 'd' + writes.length, message: { id: 'm' + writes.length } })
}
function add(id, raw) {
  const data = typeof raw === 'string' ? B('Data', raw) : { ...B('Data'), opaque: raw }
  return decode(encode(A('Add', A('ClientId', id), A('ApplicationData', B('Body', B('Type', 4), data)))))
}

const headers = [
  'From: "Example, One" <ONE@example.org>',
  'Subject: private-draft',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed;',
  '\tboundary="part"',
]
const body = Buffer.concat([
  Buffer.from(
    '--part\r\nContent-Type: text/plain\r\n\r\nhello\n\n--part\r\nContent-Disposition: attachment; filename=x.bin\r\nContent-Transfer-Encoding: base64\r\n\r\nAQIDBA==\r\n--part--\r\n',
  ),
  Buffer.from([0xf1, 0xf2]),
])
const wire = (lines, eol) => Buffer.concat([Buffer.from(lines.join(eol) + eol + eol), body])
const canonical = wire(['From: one@example.org', ...headers.slice(1)], '\r\n')
const first = await saveDraft(ctx, add('one', wire(headers, '\n')))
assert.deepEqual(first.notes, ['LF headers'])
assert.deepEqual(writes[0], canonical)
await saveDraft(ctx, add('one', canonical))
assert.equal(writes.length, 1)
const withSender = wire(['From:', 'Sender: One <one@example.org>', ...headers.slice(1)], '\r\n')
const second = await saveDraft(ctx, add('two', withSender))
assert.deepEqual(second.notes, ['empty From', 'matching Sender'])
assert.deepEqual(writes[1], canonical)
const third = await saveDraft(
  ctx,
  add(
    'three',
    canonical
      .toString('base64')
      .match(/.{1,76}/g)
      .join('\r\n'),
  ),
)
assert.deepEqual(third.notes, ['base64 wrapper'])
assert.deepEqual(writes[2], canonical)
const text = 'Subject: utf8 ✉\nContent-Type: text/plain\n\na\nb'
const fourth = await saveDraft(ctx, add('four', '\ufeff' + text))
assert.deepEqual(fourth.notes, ['UTF-8 BOM', 'LF headers'])
assert.equal(
  writes[3].toString(),
  'From: one@example.org\r\nSubject: utf8 ✉\r\nContent-Type: text/plain\r\n\r\na\nb',
)
assert(!JSON.stringify([...kv]).includes('private-draft'))
console.log('PASS MIME draft normalization, folded headers, opaque attachment bytes and canonical replay')

const wrong = 'From: private-user@example.org\r\nMIME-Version: 1.0\r\n\r\nbody'
const mismatch = 'From does not match the connected Gmail address'
const before = lookups
for (const [raw, reason] of [
  [wrong, mismatch],
  [Buffer.from(wrong).toString('base64'), mismatch],
  ['From: one@example.org\r\n' + wrong, 'Multiple draft sender headers'],
  ['Sender: private-user@example.org\n\nbody', 'Sender does not match the connected Gmail address'],
  ['Resent-From: private-user@example.org\n\nbody', 'Draft contains mail routing headers'],
  ['Return-Path: <one@example.org>\r\n\r\nbody', 'Draft contains mail routing headers'],
  ['Subject: x\nFrom: one@example.org\r\n\r\nbody', 'Mixed MIME line endings'],
  ['Subject: x\r\nFrom: one@example.org\n\nbody', 'Mixed MIME line endings'],
  ['broken\n\nbody', 'No MIME headers'],
  ['From: one@example.org', 'Missing MIME header separator'],
  ['Subject: x\nbroken\n\nbody', 'Malformed MIME header'],
  [Buffer.from('Subject: x\n\nbody\0'), 'NUL byte in draft MIME'],
  [Buffer.from('Subject: x\n\nbody').toString('base64'), 'Incomplete wrapped MIME'],
  [Buffer.alloc(0), 'Empty MIME data'],
  ['Subject: ' + 'a'.repeat(65536) + '\n\nbody', 'MIME headers exceed 64 KiB'],
]) {
  await assert.rejects(
    saveDraft(ctx, add('blocked', raw)),
    (e) => e instanceof DraftFailure && e.reason === reason && e.status === 6,
    reason,
  )
}
// Draft-only normalizations must never broaden sending permissions.
for (const raw of [
  'From:\r\nTo: one@example.org\r\n\r\nbody',
  'To: one@example.org\r\nSubject: mixed\n\nbody',
  'To: one@example.org\nBcc: other@example.org\n\nbody',
  'To: one@example.org\nCc: other@example.org\n\nbody',
  'To: one@example.org\nTo: other@example.org\n\nbody',
  'To: one@example.org\nResent-To: other@example.org\n\nbody',
  'From: other@example.org\nTo: one@example.org\n\nbody',
  'Sender: one@example.org\r\nTo: one@example.org\r\n\r\nbody',
]) {
  await assert.rejects(
    submit(ctx, C('SendMail', C('ClientId', 'send'), C('MIME', raw)), undefined, true),
    (e) => e instanceof SendFailure && !e.message.includes('@'),
  )
}
assert.equal(lookups, before)
assert.equal(writes.length, 4)
console.log(
  'PASS invalid MIME, routing and mismatched identities rejected before Google access, strict sending retained',
)

// A draft saved during a download must not skip earlier items in the same folder.
function draftWhilePaging() {
  const v = view('test@example.org', f),
    s = v.state,
    c = v.client
  c.keys[f] = 1
  const older = insert(s, 'DRAFT', 'unrelated', true, false, 'prior')
  const created = insert(s, 'DRAFT', 'local', true, false, 'new')
  const add = A('Add', A('ClientId', 'new'))
  const exchange = (key, op) => {
    const n = A(
      'Sync',
      A(
        'Collections',
        A(
          'Collection',
          A('CollectionId', f),
          A('SyncKey', key),
          A('WindowSize', 1),
          ...(op ? [A('GetChanges', 0), A('Commands', op)] : []),
        ),
      ),
    )
    return sub(
      sub(
        sync(n, s, c, () => A('ApplicationData'), op ? new Map([[op, created.id]]) : undefined),
        'Collections',
      ),
      'Collection',
    )
  }
  const upload = exchange(1, add)
  assert.equal(get(upload, 'SyncKey'), '1')
  assert(!sub(upload, 'Commands'))
  assert.equal(delivered(v, created.id), created)
  assert(!delivered(v, older.id))
  const page = exchange(1)
  assert.equal(get(sub(sub(page, 'Commands'), 'Add'), 'ServerId'), older.id)
  assert.equal(delivered(v, created.id), created)
  const key = get(page, 'SyncKey')
  assert.notEqual(key, '1')
  const last = exchange(key)
  assert(!sub(last, 'Commands'))
  assert.equal(get(last, 'SyncKey'), String(created.rev))
  assert(!sub(exchange(key), 'Commands'))
  assert(!sub(exchange(created.rev), 'Commands'))
  assert(!c.draftAdds)
  assert.equal(delivered(v, created.id), created)
  assert.equal(delivered(v, older.id), older)
  console.log('PASS acknowledged draft during initial paging, pending unrelated item, retry and cleanup')
}
draftWhilePaging()

// The same Gmail draft can have a new Mail ID or a new Gmail message.
// Neither case proves the intentions of a nearby Delete.
function compareRevisions() {
  const item = (id, remote) => ({ id, draft: 'private-container', remote })
  const save = (m, replayed = false) =>
    recordDraftSave(kv, m.id, { draft: m.draft, message: m.remote, markers: {}, replayed }, true)
  const target = (m) => blockedDraftDelete(kv, m)
  const original = item('private-first', 'private-original')
  const current = item(original.id, 'private-current')
  save(original)
  save(current)
  save(original, true)
  assert.equal(target(original), 'Delete blocked · previous save')
  assert.equal(target(current), 'Delete blocked · latest save')
  const rebound = item('private-reissued', original.remote)
  assert.equal(target(rebound), 'Delete blocked · previous save · same Gmail revision · new Mail ID')
  assert.equal(
    target(item('private-new', 'private-other')),
    'Delete blocked · latest save · different Gmail revision',
  )
  assert.equal(target(undefined), 'Delete blocked · unknown item')
  const pair = kv.get(comparisonKey)
  assert(!JSON.stringify(pair).includes('private-'))
  pair.previousAt -= 1800001
  assert(!target(original).includes('previous save'))
  pair.at -= 1800001
  assert.equal(target(current), 'Delete blocked · no recent save')
  kv.put(comparisonKey, { at: Date.now(), last: pair.last, markers: {} })
  assert.equal(target(current), 'Delete blocked · latest save · Mail ID only')
  assert.equal(target(rebound), 'Delete blocked · no matching recent save')
  console.log('PASS draft identity across changes, replay, ID reassignment, expiration and legacy records')
}
compareRevisions()

// Exercise an upgrade with an old receipt that had no input SyncKey.
// No network requests or raw identifiers leave this in-memory fixture.
async function recycledId() {
  const client = 'private-recycled-client'
  const attempt = (n, key, replay = false) =>
    saveDraft(ctx, add(client, 'Subject: private-recycled-subject\n\nVersion ' + n), undefined, replay, key)
  const originalFetch = globalThis.fetch
  let requests = 0
  let fail = 0
  globalThis.fetch = async (url, options) => {
    assert.equal(new URL(url).pathname, '/gmail/v1/users/me/drafts')
    assert.equal(options.method, 'POST')
    requests++
    if (fail) return new Response(null, { status: fail })
    return originalFetch(url, options)
  }
  const rejected = (status) => (e) => e instanceof DraftFailure && e.status === status
  try {
    const old = await attempt(1, undefined)
    assert.equal(old.addKey, undefined)
    await assert.rejects(attempt(2, 1), rejected(7))
    await assert.rejects(attempt(2, 4, true), rejected(7))
    assert.equal(requests, 1)
    fail = 429
    await assert.rejects(attempt(2, 5), rejected(111))
    assert.equal((await attempt(1, 4, true)).draft, old.draft)
    fail = 0
    const fresh = await attempt(2, 5)
    assert(fresh.reused)
    assert.notEqual(fresh.draft, old.draft)
    assert.equal((await attempt(2, 5)).draft, fresh.draft)
    await assert.rejects(attempt(3, 5), rejected(7))
    await assert.rejects(attempt(3, 4), rejected(7))
    assert.equal((await attempt(1, 6)).draft, old.draft)
    await assert.rejects(attempt(3, 6), rejected(7))
    const third = await attempt(3, 7)
    assert.notEqual(third.draft, fresh.draft)
    assert.equal((await attempt(1, 7)).draft, old.draft)
    assert.equal((await attempt(2, 7)).draft, fresh.draft)
    assert.equal(requests, 4)
    fail = 503
    await assert.rejects(attempt(4, 8), rejected(110))
    await assert.rejects(attempt(4, 9), rejected(110))
    await assert.rejects(attempt(5, 10), rejected(110))
    assert.equal(requests, 5)
    assert(!JSON.stringify([...kv]).includes(client))
    assert(!JSON.stringify([...kv]).includes('private-recycled-subject'))
  } finally {
    globalThis.fetch = originalFetch
  }
  console.log(
    'PASS legacy draft receipt, multiple reuses, exact retries, same-key conflict, 429 and uncertain write',
  )
}
await recycledId()

async function editGuards() {
  const mime = (id, header = '') =>
    'Message-ID: <private-' +
    id +
    '@example.org>\n' +
    'X-Universally-Unique-Identifier: 8FE63116-AD81-476B-82CE-99A37084714A\nSubject: Relay edit test\n' +
    header +
    '\nVersion ' +
    id
  const alternative = mime(
    'alternative',
    'Content-Type: multipart/alternative;\n\tboundary="Apple-Mail-1"\n',
  ).replace(
    'Version alternative',
    [
      '--Apple-Mail-1',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 7bit',
      '',
      'Version 1',
      '--Apple-Mail-1',
      'Content-Type: text/html; charset="utf-8"',
      'Content-Disposition: inline',
      '',
      '<p>Version 1</p>',
      '--Apple-Mail-1--',
      '',
    ].join('\n'),
  )
  const evaluate = (id, raw) =>
    saveDraft(ctx, add('variant-' + id, raw), undefined, false, 11, {
      view: view(ctx.email, f),
      version: 'v',
    })
  for (const [i, subject] of [
    'Relay edit test',
    '=?UTF-8?Q?Relay_edit_test?=',
    '=?utf-8?b?UmVsYXkgZWRpdCB0ZXN0?=',
  ].entries()) {
    const example = alternative.replace('Relay edit test', subject)
    const saved = await evaluate('ok-' + i, example)
    assert.equal(saved.editNote, 'Tracking new draft')
    assert(
      writes
        .at(-1)
        .toString()
        .endsWith(example.slice(example.indexOf('--Apple-Mail-1'))),
    )
  }
  for (const [i, raw] of [
    alternative.replace('Relay edit test', ''),
    alternative.replace('text/html', 'multipart/mixed'),
    alternative.replace('text/plain', 'text/plain; name="a.txt"'),
    alternative.replace('inline', 'inline; filename="a.html"'),
    alternative.replace('inline', 'attachment'),
    alternative.replace('text/html', 'application/pdf'),
    alternative.replace(
      '--Apple-Mail-1--',
      '--Apple-Mail-1\nContent-Type: text/plain\n\nextra\n--Apple-Mail-1--',
    ),
    alternative.replace('--Apple-Mail-1--', ''),
    alternative.replace('Content-Disposition: inline', 'Bad header'),
    alternative.replace('Version 1', 'a'.repeat(33000)),
    alternative.replace('Relay edit test', 'Relay Edit Test\nSubject: duplicate'),
  ].entries()) {
    const saved = await evaluate('bad-' + i, raw)
    assert(saved.editNote.startsWith('Saved separately') && !saved.editNote.includes('a.html'))
  }
  console.log(
    'PASS exact encoded subjects and text-only alternatives, nested/extra parts and attachment exclusions',
  )
}
await editGuards()

async function matchedGuards() {
  const uuid = '8FE63116-AD81-476B-82CE-99A37084714A'
  const mime = (n, extra = '') =>
    'Message-ID: <private-' +
    n +
    '@example.org>\nX-Universally-Unique-Identifier: ' +
    uuid +
    '\nSubject: private-title\nTo: private-recipient@example.org\n' +
    extra +
    '\nprivate-body-' +
    n
  const matching = { view: view(ctx.email, f), version: 'trial' }
  let serial = 0
  const upload = (raw, context = matching, client = ctx, key = 11) =>
    saveDraft(client, add('matched-' + ++serial, raw), undefined, false, key, context)
  const start = await upload(mime(1))
  assert.equal(start.tracking.note, 'Tracking new draft')
  const v = matching.view
  const item = insert(v.state, 'DRAFT', start.message, true, false, start.draft)
  v.client.keys[f] = item.rev
  v.client.delivered = { key: item.rev, ids: [item.id] }
  start.tracking.confirmed(item)
  assert(!JSON.stringify(v.matches).match(/private-|example.org|8FE63116/))
  // Each case starts from the same confirmed binding. Any unexpected GET
  // or PUT fails the default synthetic transport above.
  const simulate = async (context, raw = mime(2), client) => {
    const s = await upload(raw, context, client)
    assert(!s.replacement && s.draft !== start.draft)
    assert(!s.tracking.note.match(/private-|@/))
    return s
  }
  for (const raw of [
    mime(1).replace('body-1', 'body-2'),
    mime(2, 'Content-Disposition: attachment\n'),
    mime(2, 'Content-Type: multipart/mixed\n'),
    mime(2, 'Message-ID: <duplicate@example.org>\n'),
    mime(2, 'Subject: extra\n'),
    mime(2, 'In-Reply-To: <thread@example.org>\n'),
    mime(2, 'Bcc: other@example.org\n'),
    mime(2).replace('private-title', 'changed'),
    mime(2).replace('private-title', ''),
    mime(2).replace(uuid, 'unknown'),
    mime(2).replace('private-body-2', ''),
    mime(2) + 'x'.repeat(32768),
  ])
    assert.match((await simulate(structuredClone(matching), raw)).tracking.note, /Saved separately/)
  for (const change of [
    (c) => (c.view.client.delivered.ids = []),
    (c) => (c.view.state.messages[0].remote = 'web'),
    (c) => (c.view.matches.entries[0].pending = 'earlier'),
    (c) => (c.view.matches.entries[0].until = Date.now() - 1),
    (c) => (c.view.matches.entries[0].seen = Array(13).fill('earlier')),
    (c) => (c.issue = 'Older protocol'),
    (c) => (c.version = 'replaced'),
  ]) {
    const c = structuredClone(matching)
    change(c)
    await simulate(c)
  }
  await simulate(structuredClone(matching), mime(2), { ...ctx, device: 'other' })
  const network = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, options) => {
    seen.push(options.method)
    assert.equal(new URL(url).pathname, '/gmail/v1/users/me/drafts/' + start.draft)
    return Response.json({ message: { id: 'changed-in-gmail' } })
  }
  try {
    await assert.rejects(upload(mime(2)), (e) => e instanceof DraftFailure && e.reason === 'Stale draft')
    assert.deepEqual(seen, ['GET'])
  } finally {
    globalThis.fetch = network
  }
  console.log(
    'PASS automatic draft matching guards, expiry, envelope, stale revision preflight and device isolation',
  )
}
await matchedGuards()

async function delayedRevisions() {
  const v = view(ctx.email, f)
  const newest = insert(v.state, 'DRAFT', 'v3', true, false, 'stable')
  newest.initialDraftRevision = 'v1'
  newest.replacedDrafts = ['v0']
  newest.previousDraftRevision = 'v2'
  newest.draftSavedAt = Date.now()
  const original = globalThis.fetch
  try {
    for (const revision of ['v0', 'v1', 'v2', 'v3', 'web']) {
      globalThis.fetch = async (url, options) => {
        assert.equal(options.method, 'GET')
        assert.equal(new URL(url).pathname, '/gmail/v1/users/me/drafts')
        return Response.json({ drafts: [{ id: 'stable', message: { id: revision } }] })
      }
      await refreshView('stub', v, { id: f, label: 'DRAFT' }, 12, false, 1)
      assert.equal(v.state.messages.length, 1)
      if (revision !== 'web') assert.equal(v.state.messages[0].id, newest.id)
      else {
        assert.notEqual(v.state.messages[0].id, newest.id)
        assert.equal(v.state.messages[0].remote, 'web')
      }
    }
  } finally {
    globalThis.fetch = original
  }
  console.log('PASS lagging original and intermediate draft listings, distinct web revision accepted')
}
await delayedRevisions()
