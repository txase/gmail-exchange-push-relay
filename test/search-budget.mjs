import assert from 'node:assert/strict'
import { A, B, E, I } from '../src/mail.ts'
import { decode, get, sub } from '../src/codec.ts'
import { gmailItems } from '../src/inbox.ts'
import { gmail } from '../src/google.ts'
import { SearchBudget, SearchPause, searchReport, searchScope } from '../src/search-budget.ts'
function store() {
  const data = new Map()
  return { get: (k) => structuredClone(data.get(k)), put: (k, v) => data.set(k, structuredClone(v)) }
}

export async function exerciseBudget() {
  const realFetch = globalThis.fetch,
    clock = Date.now
  const originalStream = globalThis.FixedLengthStream
  globalThis.FixedLengthStream = class extends TransformStream {
    constructor(size) {
      let sent = 0
      super({
        transform(chunk, c) {
          sent += chunk.length
          c.enqueue(chunk)
        },
        flush() {
          assert.equal(sent, size)
        },
      })
    }
  }
  let now = clock()
  Date.now = () => now
  const kv = store(),
    entry = { when: now }
  let meter = new SearchBudget(kv)
  meter.begin(now)
  const calls = []
  let alternative = false,
    attachment = false,
    fail = 0,
    labels = ['INBOX', 'UNREAD']
  const headers = [
    { name: 'From', value: 'tester@example.org' },
    { name: 'Subject', value: 'test' },
    { name: 'Reply-To', value: 'reply@example.org' },
  ]
  const mail = { id: 'private', internalDate: '1555555555555', sizeEstimate: 450 }
  const remote = { ...mail, labelIds: labels }
  const msg = {
    remote: 'private',
    folder: 's123',
    findFolder: '2',
    findLabel: 'INBOX',
    id: 'u1',
    created: 1,
    label: 'SEARCH',
  }
  const rawText = () =>
    headers.map((h) => h.name + ': ' + h.value).join('\r\n') +
    (alternative
      ? '\r\nContent-Type: multipart/alternative; boundary="abc"\r\n\r\n' +
        '--abc\r\nContent-Type: text/plain\r\n\r\nHi\r\n--abc\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n<b>Hi</b>\r\n--abc--\r\n'
      : (attachment
          ? '\r\nContent-Type: multipart/mixed; boundary=sample'
          : '\r\nContent-Type: text/plain; charset=utf-8') + '\r\n\r\nHello')
  globalThis.fetch = async (url) => {
    const format = new URL(url).searchParams.get('format')
    calls.push(format)
    if (fail)
      return Response.json(
        { error: { message: 'private', errors: [{ reason: 'private' }] } },
        { status: fail, headers: { 'Retry-After': '100' } },
      )
    if (format === 'raw')
      return Response.json({ ...remote, labelIds: labels, raw: Buffer.from(rawText()).toString('base64url') })
    return Response.json({
      ...remote,
      labelIds: labels,
      payload: {
        headers,
        parts: attachment
          ? [{ filename: 'photo.jpg', mimeType: 'image/jpeg', body: { size: 16, attachmentId: 'f' } }]
          : [],
      },
    })
  }
  const read = async (track = true, schema, limit = 10000) => {
    const req = I(
      'ItemOperations',
      I(
        'Fetch',
        A('CollectionId', '2'),
        A('ServerId', msg.id),
        I(
          'Options',
          A('MIMESupport', 2),
          B('BodyPreference', B('Type', 4), B('TruncationSize', limit)),
          schema,
        ),
      ),
    )
    const result = await gmailItems(
      req,
      { messages: [msg], mailbox: 'test@example.org' },
      false,
      async () => 'token',
      false,
      undefined,
      track ? (m, shape, run) => meter.follow(entry, 0, shape, false, run) : undefined,
    )
    return Buffer.from(await new Response(result.data).arrayBuffer())
  }
  const props = (bytes) => sub(sub(sub(decode(bytes), 'Response'), 'Fetch'), 'Properties')
  try {
    const normal = await read(false)
    assert.deepEqual(calls.splice(0), ['full', 'raw'])
    const fast = await read()
    assert.deepEqual(fast, normal)
    assert.deepEqual(calls.splice(0), ['raw'])
    assert.equal(get(sub(props(fast), 'Body'), 'Data'), rawText())
    const truncated = props(await read(true, I('Schema', B('Body')), 16))
    assert.deepEqual(
      truncated.children.map((x) => x.name),
      ['Body'],
    )
    assert.equal(get(sub(truncated, 'Body'), 'Truncated'), '1')
    assert.equal(get(sub(truncated, 'Body'), 'Data'), rawText().slice(0, 16))
    assert.deepEqual(calls.splice(0), ['raw'])
    const h = props(await read(true, I('Schema', E('Subject'), E('ReplyTo'))))
    assert.deepEqual(
      h.children.map((x) => x.name),
      ['ReplyTo', 'Subject'],
    )
    assert.equal(get(h, 'ReplyTo'), 'reply@example.org')
    assert.deepEqual(calls.splice(0), ['metadata'])
    attachment = true
    const original = await read(false)
    calls.length = 0
    const withFile = await read()
    assert.deepEqual(withFile, original)
    assert.deepEqual(calls.splice(0), ['raw', 'full'])
    assert.equal(get(sub(sub(props(withFile), 'Attachments'), 'Attachment'), 'FileReference'), 'gs123.1-0')
    labels = ['TRASH']
    assert.equal(get(sub(sub(decode(await read()), 'Response'), 'Fetch'), 'Status'), '6')
    meter.finish()
    assert.equal(searchReport(kv).units, 320)
    assert.equal(searchReport(kv).raw, 4)
    assert.equal(searchReport(kv).full, 1)
    assert.equal(searchReport(kv).headers, 1)
    assert.equal(searchReport(kv).limited, 5)
    labels = ['INBOX']
    meter = new SearchBudget(kv)
    meter.begin(entry.when)
    for (let i = 0; i < 74; i++) meter.charge('messages/m?format=raw')
    meter.finish()
    meter = new SearchBudget(kv)
    const n = calls.length
    await assert.rejects(read(), SearchPause)
    meter.finish()
    assert.equal(calls.length, n)
    assert.equal(searchReport(kv).blocked, 1)
    assert.equal(searchReport(kv).units, 4760)
    // A different mailbox and the unmetered push path remain independent.
    const other = new SearchBudget(store())
    await searchScope.run(other, () => gmail('token', 'messages/m?format=full'))
    await gmail('token', 'messages/m?format=full')
    assert.equal(calls.length, n + 2)
    now += 66000
    meter = new SearchBudget(kv)
    await read()
    alternative = true
    attachment = false
    const plainAndHtml = await read(false)
    calls.length = 0
    assert.deepEqual(await read(), plainAndHtml)
    assert.deepEqual(calls, ['raw'])
    fail = 403
    await assert.rejects(read())
    meter.finish()
    assert.equal(searchReport(kv).reason, 'HTTP 403')
    assert(!searchReport(kv).retryAt)
    fail = 429
    await assert.rejects(read())
    meter.finish()
    assert.equal(searchReport(kv).retryAt, now + 100000)
    assert(!JSON.stringify(searchReport(kv)).includes('private'))
    now += 101000
    await assert.rejects(read())
    meter.finish()
    assert.equal(searchReport(kv).retryAt, now + 120000)
    console.log(
      'PASS byte-identical MIME, attachment fallback, schema, folder moves, per-account budget, restart, 403 and 429 backoff',
    )
  } finally {
    globalThis.fetch = realFetch
    Date.now = clock
    if (originalStream) globalThis.FixedLengthStream = originalStream
    else delete globalThis.FixedLengthStream
  }
}
