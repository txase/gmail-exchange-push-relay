import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { encode, decode, sub, get } from '../src/codec.ts'
import { A, B } from '../src/mail.ts'
import { C } from '../src/submit.ts'
import { MiB, uploadLimit, downloadLimit } from '../src/transfer.ts'

const sender = 'From: user@example.org\r\nTo: user@example.org\r\n'
let mime,
  attachment,
  failUpload = false,
  forward = false
const uploads = []
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')

// Emit one projected Gmail field, deliberately splitting the JSON framing
// and base64 quartets. Large fixtures live outside the workerd isolate.
function field(name, bytes) {
  let offset = 0
  return new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(Buffer.from('{\n  "' + name + '" : "'))
      },
      pull(c) {
        if (offset >= bytes.length) {
          c.enqueue(Buffer.from('"\n}\n'))
          c.close()
          return
        }
        const part = bytes.subarray(offset, offset + 49152)
        offset += part.length
        const b = Buffer.from(part.toString('base64url'))
        c.enqueue(b.subarray(0, 17))
        c.enqueue(b.subarray(17))
      },
    }),
    { headers: { 'Content-Type': 'application/json' } },
  )
}
export async function transferService(req, url) {
  const path = url.pathname.split('/me/')[1]
  const query = url.searchParams
  if (req.method === 'GET') {
    if (path === 'drafts/d1') return Response.json({ message: { id: 'before' } })
    if (path === 'messages/msg/attachments/test') {
      assert.equal(query.get('fields'), 'data')
      return field('data', attachment)
    }
    assert.equal(path, 'messages/msg')
    if (query.get('format') === 'metadata')
      return Response.json({ threadId: 'thread', payload: { headers: [] } })
    if (query.get('format') === 'raw') {
      assert.equal(query.get('fields'), 'raw')
      return field('raw', mime)
    }
    return Response.json({
      id: 'msg',
      labelIds: ['INBOX'],
      internalDate: '1700000000000',
      sizeEstimate: mime.length - 19,
      payload: {
        headers: [],
        parts: [
          {
            filename: 'large.bin',
            mimeType: 'application/octet-stream',
            body: { size: attachment.length, attachmentId: 'test' },
          },
        ],
      },
    })
  }
  assert.equal(url.pathname, '/upload/gmail/v1/users/me/' + path)
  const bytes = Buffer.from(await req.arrayBuffer())
  assert.equal(+req.headers.get('content-length'), bytes.length)
  if (query.get('uploadType') === 'multipart') {
    assert.match(req.headers.get('Content-Type'), /^multipart\/related; boundary=/)
    const text = bytes.toString('ascii', 0, 256)
    assert.match(text, /{"threadId":"thread"}/)
    assert.match(text, /Content-Type: message\/rfc822/)
  } else {
    assert.equal(query.get('uploadType'), 'media')
    assert.equal(req.headers.get('Content-Type'), 'message/rfc822')
  }
  uploads.push([req.method, path, hash(bytes)])
  if (failUpload) return new Response(null, { status: 503 })
  if (forward) {
    const marker = 'Content-Transfer-Encoding: base64\r\n\r\n'
    const start = bytes.indexOf(marker)
    assert(start >= 0)
    const end = bytes.indexOf('\r\n--relay-', start)
    assert(end > start)
    const eml = Buffer.from(bytes.toString('ascii', start + marker.length, end), 'base64')
    assert.equal(eml.includes('Bcc:'), false)
    assert.equal(
      hash(eml),
      hash(Buffer.concat([Buffer.from(sender + '\r\n'), mime.subarray(mime.indexOf('\r\n\r\n') + 4)])),
    )
  }
  return Response.json(path === 'messages/send' ? { id: 'sent' } : { id: 'd1', message: { id: 'saved' } })
}

export async function testTransfers(m) {
  const request = (path, init) => m.dispatchFetch('https://localhost/large/' + path, init)
  async function write(n, replayed = false) {
    const response = await request('write', { method: 'POST', body: encode(n) })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).replayed, replayed)
  }
  const compose = (cmd, id, opaque) => C(cmd, C('ClientId', id), { ...C('MIME'), opaque })
  const draft = (op, opaque) =>
    A(op, A('ClientId', 'saved'), A('ApplicationData', B('Body', B('Type', 4), { ...B('Data'), opaque })))
  const head = Buffer.from(
    sender +
      'MIME-Version: 1.0\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="test.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n',
  )
  const size = 25 * MiB
  const line = Buffer.alloc(57, 123).toString('base64') + '\r\n'
  const file = Buffer.concat([
    head,
    Buffer.from(
      line.repeat(Math.floor(size / 57)) + Buffer.alloc(size % 57, 123).toString('base64') + '\r\n',
    ),
  ])
  const send = compose('SendMail', 'attachment', file)
  await write(send)
  await write(send, true)
  const maximum = Buffer.alloc(uploadLimit, 'm')
  maximum.write(sender + '\r\n')
  await write(compose('SendMail', 'maximum', maximum))
  await write(draft('Add', file))
  await write(draft('Change', maximum))
  assert.deepEqual(uploads, [
    ['POST', 'messages/send', hash(file)],
    ['POST', 'messages/send', hash(maximum)],
    ['POST', 'drafts', hash(file)],
    ['PUT', 'drafts/d1', hash(maximum)],
  ])
  await write(compose('SmartReply', 'reply', file.subarray(0, MiB)))
  assert.equal(uploads.length, 5)
  mime = Buffer.alloc(7 * MiB, 'f')
  mime.write(sender + 'Bcc: hidden@example.org\r\n\r\n')
  forward = true
  await write(compose('SmartForward', 'forward', Buffer.from(sender + '\r\nForward')))
  forward = false
  assert.equal(uploads.length, 6)
  async function rejected(n, message) {
    const response = await request('write', { method: 'POST', body: encode(n) })
    assert.equal(response.status, 400)
    assert.match(await response.text(), message)
  }
  await rejected(compose('SendMail', 'big', Buffer.concat([maximum, Buffer.from('x')])), /exceeds 35 MiB/)
  assert.equal(uploads.length, 6)
  const uncertain = compose('SendMail', 'uncertain', file.subarray(0, MiB))
  failUpload = true
  await rejected(uncertain, /./)
  failUpload = false
  await rejected(uncertain, /unconfirmed/)
  assert.equal(uploads.length, 7)
  console.log('PASS forwarded EML filtering, over-limit rejection and uncertain media upload suppression')
  console.log(
    'PASS workerd media uploads, 25 MiB binary, 35 MiB MIME, retry, draft create/update and threaded reply',
  )
  attachment = Buffer.alloc(35 * MiB + 1, 0xfb)
  mime = Buffer.alloc(downloadLimit, 'm')
  mime.write(sender + '\r\n')
  const bytes = async (path) => {
    const res = await request(path)
    assert.equal(res.status, 200)
    return Buffer.from(await res.arrayBuffer())
  }
  const parts = await bytes('file?multi')
  assert.equal(parts.readUInt32LE(0), 2)
  assert.equal(parts.readUInt32LE(16), attachment.length)
  assert.equal(hash(parts.subarray(parts.readUInt32LE(12))), hash(attachment))
  const response = await bytes('mime')
  assert.notEqual(response.indexOf(mime), -1)
  assert.equal(response.length < mime.length + 2048, true)
  mime = mime.subarray(0, 7 * MiB)
  const multi = await bytes('mime?multi')
  assert.equal(multi.readUInt32LE(0), 1)
  assert.equal(multi.readUInt32LE(4) + multi.readUInt32LE(8), multi.length)
  const fetch = sub(sub(decode(multi.subarray(12)), 'Response'), 'Fetch')
  const body = sub(sub(fetch, 'Properties'), 'Body')
  assert.equal(get(body, 'EstimatedDataSize'), String(mime.length))
  assert.equal(hash(get(body, 'Data')), hash(mime))
  console.log(
    'PASS workerd streamed 35 MiB attachment, 50 MiB MIME and exact multipart offsets with inaccurate Gmail size estimates',
  )
}
