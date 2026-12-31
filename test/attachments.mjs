import assert from 'node:assert/strict'
import { gmailItems } from '../src/inbox.ts'
import { decode, get, sub } from '../src/codec.ts'
import { B, I, newState } from '../src/mail.ts'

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
await check(false, '9-1', 8)
await check(false, undefined, 6, undefined, 'g3.10-0')
size = 6 * 1024 * 1024 + 1
await check(false, undefined, 11)
labelIds = ['TRASH']
await check(false, undefined, 6)
assert.equal(downloads, 4)
console.log('PASS Gmail WBXML and multipart attachments, ranges, size and stale folder checks')
