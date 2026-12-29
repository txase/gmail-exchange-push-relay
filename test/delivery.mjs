import { strict as assert } from 'node:assert'
import { deliveryEvent, deliveryKey, deliveryReport, recordInbox } from '../src/delivery.ts'
import { A, E } from '../src/mail.ts'

const kv = new Map()
kv.put = kv.set
const key = (n) => A('Collection', A('SyncKey', n))
const reply = (n, ...fields) => A('Collection', A('Status', 1), A('SyncKey', n), ...fields)
const add = (read) =>
  A(
    'Add',
    A('ServerId', 'private-id'),
    A(
      'ApplicationData',
      E('Subject', 'private-subject'),
      E('Read', read),
      E('DateReceived', new Date().toISOString()),
    ),
  )

deliveryEvent(kv, 'Google push', '1 new to Inbox snapshot')
deliveryEvent(kv, 'Ping', 'Inbox change signaled')
recordInbox(kv, key(7), reply(7), true)
assert.match(deliveryReport(kv)[0].note, /Gmail checked · 0 added/)
const page = reply(8, A('Commands', add(1), add(0)))
recordInbox(kv, key(7), page, true)
const first = deliveryReport(kv)
assert.match(first[0].note, /2 added · 1 unread/)
assert(!JSON.stringify(first).includes('private'))
assert.deepEqual(Object.keys(first[0]).sort(), ['action', 'note', 'time'])
recordInbox(kv, undefined, reply(8), false)
assert.deepEqual(deliveryReport(kv), first)
recordInbox(kv, key(7), page, false)
assert.match(deliveryReport(kv)[0].note, /Retry/)
recordInbox(kv, key(8), reply(8), false)
assert.match(deliveryReport(kv)[0].note, /Mail returned key/)
assert.deepEqual(deliveryReport(kv)[1], first[0])
recordInbox(kv, key(8), reply(9, A('Commands', add(1))), true)
assert.match(deliveryReport(kv)[0].note, /1 added · 0 unread/)
recordInbox(kv, key(0), reply(1), false)
assert(!kv.get(deliveryKey).some((r) => r.awaiting))
for (let i = 0; i < 100; i++) deliveryEvent(kv, 'Ping', String(i))
assert.equal(deliveryReport(kv).length, 96)
assert.equal(deliveryReport(kv)[0].note, '99')
kv.get(deliveryKey)[0].time -= 86400001
assert.equal(deliveryReport(kv).length, 95)
console.log(
  'PASS Inbox zero changes, mixed unread, empty Sync, retries, explicit acknowledgement and history bounds',
)
