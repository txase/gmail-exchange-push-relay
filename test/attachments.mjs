import assert from 'node:assert/strict'
import { decodeField, envelope } from '../src/transfer.ts'
import { encodedLines, join } from '../src/upload.ts'
import { TooLarge } from '../src/google.ts'
import { gmailItems } from '../src/inbox.ts'
import { decode, get, sub } from '../src/codec.ts'
import { A, B, I, newState } from '../src/mail.ts'

// Exercise the actual Gmail attachment path, including multiple base64 chunks.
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
const bytes = Buffer.alloc(1024 * 1024 + 1)
for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251
let size = bytes.length,
  downloads = 0,
  labelIds = ['INBOX']
globalThis.fetch = async (url) => {
  const u = new URL(url)
  assert.equal(u.origin, 'https://gmail.googleapis.com')
  const path = u.pathname.split('/me/')[1]
  if (path === 'messages/msg/attachments/blob') {
    downloads++
    return Response.json({ data: bytes.toString('base64url') })
  }
  assert.equal(path, 'messages/msg')
  return Response.json({
    id: 'msg',
    labelIds,
    payload: {
      mimeType: 'multipart/mixed',
      parts: [
        { filename: 'file.bin', mimeType: 'application/octet-stream', body: { size, attachmentId: 'blob' } },
      ],
    },
  })
}
const state = {
  ...newState(),
  mailbox: 'one@example.org',
  messages: [{ id: '2:10', folder: '2', label: 'INBOX', remote: 'msg', created: 10 }],
}
async function check(multi, range, status, expected, ref = 'g2.10-0') {
  const fetch = I('Fetch', B('FileReference', ref), range ? I('Options', I('Range', range)) : undefined)
  const { data, completed } = await gmailItems(I('ItemOperations', fetch), state, multi, async () => 'local')
  let output = Buffer.from(await new Response(data).arrayBuffer())
  assert.equal(completed, status === 1 ? 1 : 0)
  if (multi) {
    assert.equal(output.readUInt32LE(0), 2)
    const header = output.readUInt32LE(4),
      length = output.readUInt32LE(8),
      offset = output.readUInt32LE(12)
    assert.equal(header, 20)
    assert.equal(offset, header + length)
    assert.equal(output.readUInt32LE(16), expected.length)
    assert.deepEqual(output.subarray(offset), expected)
    output = output.subarray(header, offset)
  }
  const result = sub(sub(decode(output), 'Response'), 'Fetch')
  assert.equal(get(result, 'Status'), String(status))
  assert.equal(get(result, 'FileReference'), ref)
  if (status !== 1) return
  const properties = sub(result, 'Properties')
  if (range) assert.equal(get(properties, 'Total'), String(size))
  if (multi) assert.equal(get(properties, 'Part'), '1')
  else assert.deepEqual(Buffer.from(get(properties, 'Data'), 'base64'), expected)
}
await check(false, undefined, 1, bytes)
await check(true, undefined, 1, bytes)
await check(true, '1-65539', 1, bytes.subarray(1, 65540))
await check(false, '1048560-1200000', 1, bytes.subarray(1048560))
await check(false, '5-99173', 1, bytes.subarray(5, 99174))
await check(false, '9-1', 8)
await check(false, undefined, 6, undefined, 'g3.10-0')
size = 50 * 1024 * 1024 + 1
await check(false, undefined, 11)
labelIds = ['TRASH']
await check(false, undefined, 6)
assert.equal(downloads, 5)
console.log('PASS Gmail WBXML and multipart attachments, ranges, size and stale folder checks')

// Byte-oriented parser tests. Split the envelope, padding and the last
// quartet, then check that corrupt input never finishes successfully.
async function field(text, max = 16, expected = 2) {
  const stream = new ReadableStream({
    start(c) {
      for (const byte of Buffer.from(text)) c.enqueue(Uint8Array.of(byte))
      c.close()
    },
  })
  return Buffer.concat(await Array.fromAsync(decodeField(stream, 'data', max, expected)))
}
for (const text of ['{"data":"-_8="}', '{"data":"-_8"}', ' {\r\n "data" : "-_8\\u003d" } \n']) {
  assert.deepEqual(await field(text), Buffer.from([251, 255]))
}
for (const text of [
  '{"raw":"-_8="}',
  '{"data":"-_8"',
  '{"data":"-_8==="}',
  '{"data":"-_9="}',
  '{"data":"-_8=","data":"-_8="}',
  '{"data":"-_8$"}',
  '{"data":"AQ=="}',
]) {
  await assert.rejects(field(text))
}
await assert.rejects(field('{"data":"-_8="}', 1), TooLarge)
const request = (data) => new Request('https://relay.example.com', { method: 'POST', body: data })
await assert.rejects(envelope(request(Buffer.alloc(65537)), 65536), TooLarge)
const chunked = request(Buffer.alloc(70000, 10))
assert.deepEqual(await envelope(chunked, 80000), Buffer.alloc(70000, 10))
const short = request(Buffer.alloc(100))
short.headers.set('content-length', '175')
await assert.rejects(envelope(short, 200), /Incomplete/)
const mixed = Buffer.alloc(170000, 43)
assert.equal(
  Buffer.concat([...encodedLines(join(mixed.subarray(0, 1), mixed.subarray(1))).chunks()]).toString(),
  mixed.toString('base64').replace(/.{1,76}/g, '$&\r\n'),
)
console.log(
  'PASS split, padded and malformed downloads, short and oversized requests, wrapped MIME across blocks',
)

// A corrupt download after valid blocks must fail the response stream.
labelIds = ['INBOX']
size = bytes.length - 1
const batch = I('ItemOperations', I('Fetch', B('FileReference', 'g2.10-0')))
const broken = await gmailItems(batch, state, true, async () => 'local')
await assert.rejects(new Response(broken.data).arrayBuffer(), /Incomplete mail transfer/)
console.log('PASS late size mismatch aborts multipart download')

// Small body previews can finish without reading the rest of a large
// message. Gmail's estimate need not be exact for this to be safe.
let rawCalls = 0,
  stopped = 0
globalThis.fetch = async (url) => {
  const u = new URL(url)
  if (u.searchParams.get('format') !== 'raw')
    return Response.json({
      id: 'msg',
      labelIds: ['INBOX'],
      internalDate: '1700000000000',
      sizeEstimate: 8 * 1024 * 1024,
      payload: { headers: [] },
    })
  rawCalls++
  assert.equal(u.searchParams.get('fields'), 'raw')
  return new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(Buffer.from('{"raw":"' + Buffer.alloc(90000, 81).toString('base64url')))
      },
      cancel() {
        stopped++
      },
    }),
  )
}
for (const allOrNone of [0, 1]) {
  const mime = I(
    'Fetch',
    A('CollectionId', '2'),
    A('ServerId', '2:10'),
    I(
      'Options',
      A('MIMESupport', 2),
      B('BodyPreference', B('Type', 4), B('TruncationSize', 500), B('AllOrNone', allOrNone)),
    ),
  )
  const { data } = await gmailItems(I('ItemOperations', mime), state, false, async () => 'local')
  const root = decode(Buffer.from(await new Response(data).arrayBuffer()))
  const body = sub(sub(sub(sub(root, 'Response'), 'Fetch'), 'Properties'), 'Body')
  assert.equal(get(body, 'Truncated'), '1')
  assert.equal(get(body, 'Data'), allOrNone ? '' : 'Q'.repeat(500))
}
assert.equal(rawCalls, 2)
assert.equal(stopped, 2)
console.log('PASS bounded previews and AllOrNone cancel large downloads early')
