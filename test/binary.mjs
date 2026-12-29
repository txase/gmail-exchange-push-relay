import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { A, B, I } from '../src/mail.ts'
import { encode, decode, get, sub, all, wbxml, multipart } from '../src/codec.ts'

// Only exercise the generated test message in an isolated local mailbox.
export async function binary(origin, token) {
  assert.equal(new URL(origin).hostname, 'localhost')
  const adminHeaders = { ...token.headers, 'Content-Type': 'application/json' }
  const delivery = await fetch(origin + '/api/deliver', {
    method: 'POST',
    redirect: 'error',
    headers: adminHeaders,
    body: JSON.stringify({ subject: 'Binary transfer', body: 'Save to Files.', file: 'small', delay: 0 }),
  })
  assert.equal(delivery.status, 200)
  const status = async () =>
    (await fetch(origin + '/api/status', { headers: adminHeaders, redirect: 'error' })).json()
  const filename = (await status()).messages[0].file
  const id = '2:' + filename.slice(6, -4)
  const endpoint =
    origin + '/Microsoft-Server-ActiveSync?User=' + token.user + '&DeviceType=Test&DeviceId=RELAYTEST01&Cmd='
  async function run(doc, multi = false) {
    const headers = {
      authorization: 'Basic ' + Buffer.from(token.user + ':' + token.password).toString('base64'),
      'MS-ASProtocolVersion': '14.1',
      'Content-Type': wbxml,
    }
    if (multi) headers['MS-ASAcceptMultiPart'] = 'T'
    const r = await fetch(endpoint + doc.name, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: encode(doc),
      signal: AbortSignal.timeout(20000),
    })
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('Content-Type'), multi ? multipart : wbxml)
    const b = Buffer.from(await r.arrayBuffer())
    return multi ? b : decode(b)
  }
  async function collection(key, ...options) {
    const root = await run(
      A('Sync', A('Collections', A('Collection', A('SyncKey', key), A('CollectionId', 2), ...options))),
    )
    const col = sub(sub(root, 'Collections'), 'Collection')
    assert.equal(get(col, 'Status'), '1')
    return col
  }
  const start = await collection(0)
  const initial = await collection(
    get(start, 'SyncKey'),
    A('GetChanges'),
    A('Options', B('BodyPreference', B('Type', 1))),
  )
  const item = all(sub(initial, 'Commands'), 'Add').find((x) => get(x, 'ServerId') === id)
  assert(item, 'Selected message is missing')
  const info = sub(item, 'ApplicationData')
  const attachment = sub(sub(info, 'Attachments'), 'Attachment')
  assert.equal(get(attachment, 'DisplayName'), filename)
  assert.equal(+get(attachment, 'EstimatedDataSize'), 1048576)
  const expected = Buffer.alloc(
    1048576,
    Buffer.from('Mail Relay  |  Synthetic attachment ' + id + '  |  ' + get(info, 'DateReceived') + '\r\n'),
  )
  const read = async (limit) => {
    const options = A(
      'Options',
      B('BodyPreference', B('Type', 4), limit ? B('TruncationSize', limit) : undefined),
      A('MIMESupport', 2),
    )
    const result = await collection(
      get(initial, 'SyncKey'),
      A('GetChanges', 0),
      options,
      A('Commands', A('Fetch', A('ServerId', id))),
    )
    const fetched = sub(sub(result, 'Responses'), 'Fetch')
    assert.equal(get(fetched, 'Status'), '1')
    return sub(sub(fetched, 'ApplicationData'), 'Body')
  }
  const partial = await read(8192)
  assert.equal(get(partial, 'Truncated'), '1')
  const full = await read()
  assert.equal(get(full, 'Truncated'), '0')
  const msg = get(full, 'Data')
  assert.equal(get(partial, 'Data'), msg.slice(0, 8192))
  assert.equal(+get(full, 'EstimatedDataSize'), msg.length)
  const b64 = msg.split('Content-Transfer-Encoding: base64\r\n\r\n')[2].split('\r\n--')[0]
  assert(Buffer.from(b64, 'base64').equals(expected))
  const ref = get(attachment, 'FileReference')
  const download = await run(
    I('ItemOperations', I('Fetch', I('Store', 'Mailbox'), B('FileReference', ref))),
    true,
  )
  assert.equal(download.readUInt32LE(0), 2)
  assert.equal(download.readUInt32LE(16), expected.length)
  assert(download.subarray(download.readUInt32LE(12)).equals(expected))
  const { events } = await status()
  assert(
    events.some(
      (e) =>
        e.action === 'Sync' &&
        e.note.includes(filename + ' · Partial MIME · 8,192 of ' + msg.length.toLocaleString('en-US')),
    ),
  )
  assert(
    events.some(
      (e) =>
        e.action === 'Sync' &&
        e.note.includes(filename + ' · Full MIME · ' + msg.length.toLocaleString('en-US')),
    ),
  )
  assert(
    events.some((e) => e.action === 'ItemOperations' && e.note.includes(filename + ' · 1,048,576 bytes')),
  )
  console.log(
    'PASS',
    filename,
    'file bytes',
    expected.length,
    'MIME bytes',
    msg.length,
    'preview',
    8192,
    'SHA256',
    createHash('sha256').update(expected).digest('hex'),
  )
}
