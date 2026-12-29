import assert from 'node:assert/strict'
import { pdf } from '../src/fixture.ts'
import { encode, decode, get, sub, all, wbxml, multipart } from '../src/codec.ts'
import { I, B, A } from '../src/mail.ts'

// Test only the synthetic Inbox. All live commands are reads from a
// separate client cursor. No updates are sent to the phone's messages.
export async function files(origin, token, createLocal = false) {
  const headers = {
    'Content-Type': wbxml,
    'MS-ASProtocolVersion': '14.1',
    authorization: 'Basic ' + Buffer.from(token.user + ':' + token.password).toString('base64'),
  }
  const url =
    origin + '/Microsoft-Server-ActiveSync?DeviceId=RELAYTEST01&DeviceType=Test&User=' + token.user + '&Cmd='
  if (createLocal) {
    assert.equal(new URL(origin).hostname, 'localhost')
    const r = await fetch(origin + '/api/deliver', {
      method: 'POST',
      headers: { ...token.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: 'Preview test ✓',
        body: 'Verify PDF attachment.',
        file: 'pdf',
        delay: 0,
      }),
    })
    assert.equal(r.status, 200)
  }
  async function run(command, body, multi = false) {
    const response = await fetch(url + command, {
      method: 'POST',
      redirect: 'error',
      headers: { ...headers, ...(multi ? { 'MS-ASAcceptMultiPart': 'T' } : {}) },
      body,
    })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('Content-Type'), multi ? multipart : wbxml)
    return Buffer.from(await response.arrayBuffer())
  }
  // MS-ASCMD 4.10.4.1: use literal WBXML for discovery and file access so
  // a mistaken token in the Worker is not hidden by the same client codec.
  function sync(key) {
    return run(
      'Sync',
      Buffer.from(
        '03016a00455c4f4b03' + (key ? '31' : '30') + '00015203320001' + (key ? '1e13' : '') + '010101',
        'hex',
      ),
    )
  }
  await sync(0)
  const raw = await sync(1)
  const changes = all(sub(sub(sub(decode(raw), 'Collections'), 'Collection'), 'Commands'), 'Add')
  const docs = []
  for (const op of changes) {
    const app = sub(op, 'ApplicationData')
    const meta = sub(sub(app, 'Attachments'), 'Attachment')
    if (!meta) continue
    const name = get(meta, 'DisplayName')
    if (!/\.(txt|pdf)$/.test(name)) continue
    const ref = get(meta, 'FileReference'),
      id = get(op, 'ServerId')
    assert.equal(ref, (id + ':0').replaceAll(':', '%3a'))
    const len = +get(meta, 'EstimatedDataSize')
    const signature = Buffer.concat([
      Buffer.from('00114e4f5003', 'hex'),
      Buffer.from(name),
      Buffer.from('00015103', 'hex'),
      Buffer.from(ref),
      Buffer.from('000152033100014c03', 'hex'),
      Buffer.from(String(len)),
      Buffer.from('000101014a', 'hex'),
    ])
    assert(raw.includes(signature), 'Missing MS-ASEMAIL text attachment layout')
    const expected = name.endsWith('.pdf')
      ? pdf
      : Buffer.alloc(
          1024,
          Buffer.from(
            'Mail Relay  |  Synthetic attachment ' + id + '  |  ' + get(app, 'DateReceived') + '\r\n',
          ),
        )
    assert.equal(len, expected.length)
    const fileReq = (value) =>
      Buffer.concat([
        Buffer.from('03016a000014454647034d61696c626f78000100115103', 'hex'),
        Buffer.from(value),
        Buffer.from('00010101', 'hex'),
      ])
    for (const value of createLocal ? [ref, ref.replaceAll('%3a', ':'), ref.toUpperCase()] : [ref]) {
      const result = decode(await run('ItemOperations', fileReq(value)))
      const fetch = sub(sub(result, 'Response'), 'Fetch')
      assert.equal(get(fetch, 'Status'), '1')
      assert.equal(get(fetch, 'FileReference'), value)
      const props = sub(fetch, 'Properties')
      assert.equal(get(props, 'ContentType'), name.endsWith('.pdf') ? 'application/pdf' : 'text/plain')
      assert(Buffer.from(get(props, 'Data'), 'base64').equals(expected))
    }
    const bytes = await run('ItemOperations', fileReq(ref), true)
    assert.equal(bytes.readUInt32LE(), 2)
    assert.equal(bytes.readUInt32LE(16), len)
    assert(bytes.subarray(bytes.readUInt32LE(12)).equals(expected))
    const item = async (max, support = 2, allOrNone = false) => {
      const query = I(
        'ItemOperations',
        I(
          'Fetch',
          I('Store', 'Mailbox'),
          A('CollectionId', 2),
          A('ServerId', id),
          I(
            'Options',
            A('MIMESupport', support),
            B(
              'BodyPreference',
              B('Type', 4),
              max ? B('TruncationSize', max) : undefined,
              allOrNone ? B('AllOrNone', 1) : undefined,
            ),
          ),
        ),
      )
      const tree = decode(await run('ItemOperations', encode(query)))
      return sub(sub(sub(sub(tree, 'Response'), 'Fetch'), 'Properties'), 'Body')
    }
    const mime = await item()
    assert.equal(get(mime, 'Type'), '4')
    const msg = get(mime, 'Data')
    assert.equal(+get(mime, 'EstimatedDataSize'), Buffer.byteLength(msg))
    assert(msg.includes('Content-Disposition: attachment; filename="' + name + '"'))
    const data = msg.split('Content-Transfer-Encoding: base64\r\n\r\n')[2].split('\r\n--')[0]
    assert(Buffer.from(data, 'base64').equals(expected))
    if (createLocal) {
      const partial = await item(256)
      assert.equal(get(partial, 'Truncated'), '1')
      assert.equal(get(partial, 'Data'), msg.slice(0, 256))
      assert.equal(get(await item(100, 2, true), 'Data'), '')
      assert.equal(get(await item(100, 1), 'Type'), '1')
    }
    docs.push({ name, id, msg })
    console.log('PASS', name, len, 'bytes, literal wire tags, inline, multipart and MIME')
  }
  assert(docs.some((d) => d.name.endsWith('.txt')))
  assert(docs.some((d) => d.name.endsWith('.pdf')))
  // The same MIME message must be retrievable on the Sync path.
  const query = A(
    'Sync',
    A(
      'Collections',
      A(
        'Collection',
        A('SyncKey', 1),
        A('CollectionId', 2),
        A('GetChanges'),
        A('Options', B('BodyPreference', B('Type', 4), B('TruncationSize', 8192)), A('MIMESupport', 2)),
      ),
    ),
  )
  const items = all(
    sub(sub(sub(decode(await run('Sync', encode(query))), 'Collections'), 'Collection'), 'Commands'),
    'Add',
  )
  for (const d of docs) {
    const app = sub(
      items.find((i) => get(i, 'ServerId') === d.id),
      'ApplicationData',
    )
    assert.equal(get(sub(app, 'Body'), 'Data'), d.msg)
  }
  console.log('PASS MIME parity for Sync and ItemOperations')
}
