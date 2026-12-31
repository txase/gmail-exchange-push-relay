import assert from 'node:assert/strict'
import { decode, encode, get, sub, wire } from '../src/codec.ts'
import { gmailSync, preview, reconcile } from '../src/inbox.ts'
import { A, B, newClient, newState } from '../src/mail.ts'
import { phonePull } from './paging.mjs'

globalThis.FixedLengthStream = class extends TransformStream {
  constructor() {
    super()
  }
}
const part = (mimeType, text) => ({
  mimeType,
  body: { data: Buffer.from(text).toString('base64url'), size: Buffer.byteLength(text) },
})
const plain = (text) => part('text/plain', text)
const html = (text) => part('text/html', text)
const markup = '<div>Delivery <b>today</b> &amp; tomorrow</div>'
const raw = 'Content-Type: text/html; charset=utf-8\r\n\r\n' + markup
const text = 'Delivery today & tomorrow'
const token = async () => 'fixture'
const path = (tag, ...names) => names.reduce((el, name) => sub(el, name), tag)
const reads = []
let mail
globalThis.fetch = async (url) => {
  const u = new URL(url)
  assert.equal(u.origin + u.pathname, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/msg')
  const format = u.searchParams.get('format')
  reads.push(format)
  return Response.json(format === 'raw' ? { raw: Buffer.from(raw).toString('base64url') } : mail)
}

// Use the phone's 500-byte Sync preference and inspect the encoded response.
async function receive(payload, snippet, expected, truncated = false) {
  const state = { ...newState(), mailbox: 'test@example.org' }
  const client = newClient()
  reconcile(state, { ids: ['msg'], unread: new Set(['msg']), more: false })
  reads.length = 0
  mail = {
    id: 'msg',
    labelIds: ['INBOX', 'UNREAD'],
    internalDate: '1700000000000',
    sizeEstimate: raw.length,
    payload,
    snippet,
  }
  async function sync(collection) {
    const req = decode(encode(A('Sync', A('Collections', collection))))
    const data = wire(await gmailSync(req, state, client, token, undefined, true))
    return path(decode(new Uint8Array(await new Response(data).arrayBuffer())), 'Collections', 'Collection')
  }
  const start = await sync(phonePull('2', 0))
  const col = await sync(phonePull('2', get(start, 'SyncKey')))
  const add = path(col, 'Commands', 'Add')
  const app = sub(add, 'ApplicationData')
  const body = sub(app, 'Body')
  assert.equal(get(body, 'Type'), '1')
  assert.equal(get(body, 'Data'), expected)
  assert.equal(get(body, 'Truncated'), truncated ? '1' : '0')
  assert.equal(get(app, 'Read'), '0')
  assert.deepEqual(reads, ['full'])
  return { sync, col, add, app }
}

const { sync, col, add, app } = await receive(html(markup), '<b>Wrong snippet</b>', text)
assert.equal(get(app, 'NativeBodyType'), '2')
const fetch = await sync(
  A(
    'Collection',
    A('SyncKey', get(col, 'SyncKey')),
    A('CollectionId', '2'),
    A('Options', A('MIMESupport', 2), B('BodyPreference', B('Type', 4))),
    A('Commands', A('Fetch', A('ServerId', get(add, 'ServerId')))),
  ),
)
const original = path(fetch, 'Responses', 'Fetch', 'ApplicationData', 'Body')
assert.equal(get(original, 'Type'), '4')
assert.equal(get(original, 'Data'), raw)
await receive(plain(markup), 'Wrong snippet', text)
await receive(
  plain('Contact <me@example.org><br>Today &amp; tomorrow'),
  '',
  'Contact <me@example.org>\r\nToday & tomorrow',
)
await receive(plain('It&#39;s &lt;b&gt;ready&lt;/b&gt; &amp; waiting'), '', "It's ready & waiting")
await receive({ mimeType: 'text/html', body: { attachmentId: 'external' } }, markup, text)
assert.equal((await preview('fixture', { remote: 'msg' })).snippet, text)
await receive({}, 'One &amp; two &#x1f34e;', 'One & two 🍎')
await receive(html('<style>hidden</style>'), 'Fallback &amp; more', 'Fallback & more')
const literal = 'A < B & C > D. <me@example.org> <https://example.org/?a=b&copy=3> vector<int>'
await receive({ mimeType: 'multipart/alternative', parts: [html(markup), plain(literal)] }, markup, literal)
await receive(
  {
    mimeType: 'multipart/mixed',
    parts: [
      { ...plain('File contents'), filename: 'draft.txt' },
      { ...html('Another file'), headers: [{ name: 'Content-Disposition', value: 'attachment' }] },
      { mimeType: 'multipart/alternative', parts: [plain(' \r\n'), html(markup)] },
    ],
  },
  '',
  text,
)
console.log(
  'PASS type-1 Inbox bodies, mislabeled HTML, snippet fallback, plain alternatives and original MIME',
)
await receive(
  html(
    '<!DOCTYPE html><head><title>Ignore</title><style>.hide{color:red}</style></head>' +
      '<body><!-- ignore --><script>bad()</script><div hidden>hidden</div>' +
      '<div style="color:red; DISPLAY: none !important"><p>private</p></div>' +
      '<span aria-hidden="true">x</span>&zwnj;&nbsp;<img src="https://example.org/pixel">' +
      '<p>Here&#8217;s a <a href="https://example.org">li<strong>nk</strong></a>.</p>' +
      '<table><tr><td>One</td><td>Two</td></tr></table>Bye<br>now.</body>',
  ),
  '',
  'Here’s a link.\r\nOne\r\nTwo\r\nBye\r\nnow.',
)
await receive(html('<p>' + 'X'.repeat(499) + '&#x1f34e;</p>'), '', 'X'.repeat(499), true)
await receive(html('<p>' + 'ab '.repeat(80000) + '</p>'), '', 'ab '.repeat(166) + 'ab', true)
await receive(html(' '.repeat(4094) + '&amp; more'), '', '& more')
await receive(plain('<div>' + '<b>ab</b>'.repeat(2000) + '</div>'), '', 'ab'.repeat(250), true)
console.log(
  'PASS hidden HTML, inline spacing, block boundaries and UTF-8 truncation without extra Gmail reads',
)
