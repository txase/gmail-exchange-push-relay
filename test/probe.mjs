import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { encode, decode, all, get, sub, multipart, wbxml, query } from '../src/codec.ts'
import { F, A, B, E, S, G, I, P, V, M } from '../src/mail.ts'
export async function run(origin, token, args, mode) {
  const local = mode === 'local'
  const wait = args.includes('--alarm') ? 30 : 0
  const device = 'RELAYTEST01'
  const eas = origin + '/Microsoft-Server-ActiveSync'
  const authorization = 'Basic ' + Buffer.from(token.user + ':' + token.password).toString('base64')
  const endpoint = (cmd) =>
    eas + '?Cmd=' + cmd + '&User=' + token.user + '&DeviceId=' + device + '&DeviceType=iPhone'
  const raw = (url, opt = {}) => fetch(url, { redirect: 'error', signal: AbortSignal.timeout(85000), ...opt })
  const admin = async (path = 'status', data) => {
    const r = await raw(origin + '/api/' + path, {
      method: data ? 'POST' : 'GET',
      headers: { ...token.headers, 'Content-Type': 'application/json' },
      body: data ? JSON.stringify(data) : undefined,
    })
    assert.equal(r.status, 200, 'Admin ' + path + ' HTTP ' + r.status)
    return r.json()
  }
  const request = async (n, cmd = n.name, multi = false, compact = false) => {
    let url = endpoint(cmd)
    if (compact) {
      const data = Buffer.from([
        141,
        19,
        9,
        4,
        device.length,
        ...Buffer.from(device),
        0,
        6,
        ...Buffer.from('iPhone'),
        7,
        1,
        2,
      ])
      url = eas + '?' + data.toString('base64')
    }
    const r = await raw(url, {
      method: 'POST',
      headers: {
        authorization,
        'MS-ASProtocolVersion': '14.1',
        'Content-Type': wbxml,
        ...(multi ? { 'MS-ASAcceptMultiPart': 'T' } : {}),
      },
      body: n ? encode(n) : undefined,
    })
    assert.equal(r.status, 200, cmd + ' HTTP ' + r.status)
    const buf = Buffer.from(await r.arrayBuffer())
    if (multi || compact) {
      assert.equal(r.headers.get('Content-Type'), multipart)
      assert.equal(buf.readUInt32LE(), 2)
      assert.equal(buf.readUInt32LE(4), 20)
      const offset = buf.readUInt32LE(12)
      assert.equal(buf.readUInt32LE(8), offset - 20)
      assert.equal(offset + buf.readUInt32LE(16), buf.length)
      return { root: decode(buf.subarray(20, offset)), file: buf.subarray(offset) }
    }
    assert.equal(r.headers.get('Content-Type'), wbxml)
    return { root: decode(buf), resumed: r.headers.get('X-Relay-Resumed') }
  }
  const send = async (...params) => (await request(...params)).root
  const sync = async (key, commands, limit = 24) => {
    const n = await send(
      A(
        'Sync',
        A(
          'Collections',
          A(
            'Collection',
            A('SyncKey', key),
            A('CollectionId', '2'),
            key !== '0' ? A('GetChanges') : undefined,
            A('WindowSize', limit),
            A('Options', B('BodyPreference', B('Type', 2), B('TruncationSize', 4096))),
            commands,
          ),
        ),
      ),
    )
    const c = sub(sub(n, 'Collections'), 'Collection')
    assert.equal(get(c, 'Status'), '1')
    return {
      key: get(c, 'SyncKey'),
      changes: sub(c, 'Commands')?.children ?? [],
      more: !!sub(c, 'MoreAvailable'),
    }
  }
  const heartbeat = (sec) =>
    P('Ping', P('HeartbeatInterval', sec), P('Folders', P('Folder', P('Id', 2), P('Class', 'Email'))))
  assert.equal(
    encode(heartbeat(60)).toString('hex'),
    '03016a00000d45480336300001494a4b033200014c03456d61696c0001010101',
  )
  assert.throws(() => decode(Buffer.from([3, 1, 106, 0, 69, 3, 90])))
  assert.equal(query(new URL(eas + '?jAAJBAp2MTQwRGV2aWNlAApTbWFydFBob25l')).cmd, 'Sync')
  const opts = await raw(eas, { method: 'OPTIONS' })
  assert.equal(opts.headers.get('MS-ASProtocolVersions'), '14.1')
  assert.match(opts.headers.get('MS-ASProtocolCommands'), /Ping/)
  assert.equal((await raw(endpoint('Sync'), { method: 'POST' })).status, 401)
  assert.equal((await raw(origin + '/api/status', { headers: { authorization } })).status, 401)
  const provision = await send(
    V('Provision', V('Policies', V('Policy', V('PolicyType', 'MS-EAS-Provisioning-WBXML')))),
  )
  assert.equal(get(sub(sub(provision, 'Policies'), 'Policy'), 'Status'), '2')
  assert.equal(
    get(await send(S('Settings', S('DeviceInformation', S('Set', S('Model', 'test'))))), 'Status'),
    '1',
  )
  const folders = await send(F('FolderSync', F('SyncKey', 0)))
  assert.equal(get(sub(folders, 'Changes'), 'Count'), '4')
  assert.equal(get(sub(await send(F('FolderSync', F('SyncKey', 1))), 'Changes'), 'Count'), '0')
  const start = await sync('0')
  assert.equal(start.key, '1')
  assert.equal(start.changes.length, 0)
  const initial = await sync(start.key)
  assert(initial.changes.length > 0)
  const key = initial.key
  const itemEstimate = await send(
    G('GetItemEstimate', G('Collections', G('Collection', G('CollectionId', 2), A('SyncKey', key)))),
  )
  assert.equal(get(sub(sub(itemEstimate, 'Response'), 'Collection'), 'Estimate'), '0')
  assert.equal(get(await send(heartbeat(3600)), 'HeartbeatInterval'), '1800')
  console.log(
    'PASS',
    mode,
    'authentication, no policy, folder discovery, initial Sync, estimate, heartbeat negotiation',
  )
  const pending = request(heartbeat(120))
  pending.catch(() => {})
  for (let i = 0; i < 12; i++) {
    if ((await admin()).listeners.length) break
    if (i === 11) throw Error('No waiting Ping')
    await sleep(350)
  }
  const delivery = {
    subject: 'ActiveSync verification',
    body: 'Synthetic <mail> & sample attachment ✓',
    file: args.includes('--large') ? 'stress' : 'small',
    delay: wait,
  }
  await admin('deliver', delivery)
  const notification = await pending
  assert.equal(get(notification.root, 'Status'), '2')
  assert.equal(get(sub(notification.root, 'Folders'), 'Folder'), '2')
  console.log('PASS Ping signalled, delay', wait, 's, replaced DO instance:', notification.resumed)
  assert.equal(get(await send(null, 'Ping'), 'Status'), '2')
  const delta = await sync(key)
  assert.equal(delta.changes.length, 1)
  const m = delta.changes[0],
    id = get(m, 'ServerId'),
    data = sub(m, 'ApplicationData')
  assert.equal(get(data, 'Subject'), delivery.subject)
  assert.match(get(sub(data, 'Body'), 'Data'), /&lt;mail&gt;/)
  assert.equal((await sync(key)).changes.length, 1)
  assert.equal((await sync(delta.key)).changes.length, 0)
  const ref = get(sub(sub(data, 'Attachments'), 'Attachment'), 'FileReference')
  assert(ref)
  const op = (range) =>
    I(
      'ItemOperations',
      I(
        'Fetch',
        I('Store', 'Mailbox'),
        B('FileReference', ref),
        range ? I('Options', I('Range', range)) : undefined,
      ),
    )
  const props = (n) => sub(sub(sub(n, 'Response'), 'Fetch'), 'Properties')
  const inline = Buffer.from(get(props(await send(op())), 'Data'), 'base64')
  assert.equal(inline.length, delivery.file === 'stress' ? 26214400 : 1048576)
  const binary = await request(op(), 'ItemOperations', true)
  assert.equal(get(props(binary.root), 'Part'), '1')
  assert(binary.file.equals(inline))
  const slice = await request(op('798-19990'), 'ItemOperations', false, true)
  assert(slice.file.equals(inline.subarray(798, 19991)))
  const full = await send(
    I('ItemOperations', I('Fetch', I('Store', 'Mailbox'), A('CollectionId', 2), A('ServerId', id))),
  )
  assert.equal(get(props(full), 'Subject'), delivery.subject)
  console.log(
    'PASS replay, delta, ItemOperations body, inline and multipart match for',
    inline.length,
    'bytes, plus compact URL range fetch',
  )
  const mark = await sync(
    delta.key,
    A('Commands', A('Change', A('ServerId', id), A('ApplicationData', E('Read', 1)))),
  )
  assert.equal(get(sub(mark.changes[0], 'ApplicationData'), 'Read'), '1')
  if (local) {
    const moved = await send(
      M('MoveItems', M('Move', M('SrcMsgId', id), M('SrcFldId', '2'), M('DstFldId', '4'))),
    )
    assert.equal(get(sub(moved, 'Response'), 'Status'), '3')
    const removed = await sync(mark.key)
    assert.equal(removed.changes[0].name, 'Delete')
    await sync('0')
    const fresh = await sync('1')
    assert.equal(fresh.key, removed.key, 'First sync must advance past historical deletes')
    assert.equal((await sync(fresh.key)).changes.length, 0)
    console.log('PASS initial sync after deletion')
    await admin('deliver', { ...delivery, delay: 30 })
    assert((await admin()).job)
    await admin('cancel', {})
    assert(!(await admin()).job)
    for (let i = 0; i < 3; i++) await admin('deliver', { ...delivery, delay: 0 })
    const partial = await sync('1', undefined, 1)
    assert(partial.more)
    assert.equal(partial.changes.length, 1)
    console.log('PASS move, cancel timer, windowing')
  } else {
    const del = await sync(mark.key, A('Commands', A('Delete', A('ServerId', id))))
    assert.equal(del.changes[0].name, 'Delete')
  }
  console.log('PASS read change and removal of probe message')
}
