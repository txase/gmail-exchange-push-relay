import assert from 'node:assert/strict'
import { beginScroll, beginPaging, scrollPage } from '../src/scroll.ts'
import { interruptPaging, pagingReport } from '../src/paging.ts'
import { A, B, newClient } from '../src/mail.ts'
import { get, sub, all, encode, decode } from '../src/codec.ts'

// The recorded iOS 3-day Sync, reconstructed only from its protocol fields.
export function phonePull(folder, key, filter = 2) {
  return A(
    'Collection',
    A('SyncKey', key),
    A('CollectionId', folder),
    A('GetChanges'),
    A('WindowSize', 25),
    A(
      'Options',
      A('FilterType', filter),
      A('MIMETruncation', 1),
      A('Conflict', 0),
      A('MIMESupport', 0),
      B('BodyPreference', B('Type', 1), B('TruncationSize', 500)),
    ),
  )
}
export function pagingReplay() {
  function fresh(initialOffsets = [50, 100, 150]) {
    const parent = beginScroll('demo', 'test')
    parent.first = parent.started
    assert(beginPaging(parent))
    const trial = parent.paging,
      client = newClient()
    function send(offset, filter = 2, key = trial.synced.key, solo = true) {
      const col = decode(encode(phonePull(trial.folder, key, filter)))
      const res = scrollPage(trial, client, col, 0, solo, trial.started + offset)
      assert.equal(get(res, 'Status'), '1')
      return {
        ids: all(sub(res, 'Commands'), 'Add').map((m) => get(m, 'ServerId')),
        more: !!sub(res, 'MoreAvailable'),
      }
    }
    send(0)
    const initial = initialOffsets.map((t) => send(t))
    assert.deepEqual(
      initial.map((x) => x.more),
      [true, true, false],
    )
    assert.equal(trial.synced.count, 36)
    return { parent, trial, send, ids: initial.flatMap((x) => x.ids) }
  }
  const { trial, send, ids, parent } = fresh()
  for (const time of [1100, 1330, 11200, 11500]) assert.equal(send(time).ids.length, 0)
  // Replay the three top refreshes. All are isolated requests.
  for (const time of [6315, 10050, 13712]) {
    assert.equal(send(20000 + time).ids.length, 0)
    interruptPaging(parent)
  }
  const sizes = []
  for (const burst of [
    [5461, 5676],
    [7841, 8058, 8366, 8589],
    [12074, 12332],
    [16260, 16635],
  ]) {
    let count = 0
    for (const time of burst) {
      const res = send(50000 + time)
      assert(!res.more)
      count += res.ids.length
      ids.push(...res.ids)
    }
    sizes.push(count)
    interruptPaging(parent)
  }
  assert.deepEqual(sizes, [12, 0, 12, 12])
  assert.equal(new Set(ids).size, 72)
  assert.equal(ids.length, 72)
  for (let i = 0; i < 10; i++) assert.equal(send(75000 + i * 250).ids.length, 0)
  assert.equal(trial.synced.count, 72)
  const repeat = fresh()
  const oldKey = repeat.trial.synced.key
  const pages = [0, 240, 470, 710].map((t) => repeat.send(24000 + t))
  assert.deepEqual(
    pages.map((p) => p.ids.length),
    [0, 12, 0, 0],
  )
  assert.deepEqual(repeat.send(24900, 2, oldKey), pages[1])
  assert.equal(repeat.trial.synced.count, 48)
  assert.equal(pagingReport(repeat.trial).events.filter((e) => e.note.startsWith('Pair')).length, 1)
  // First iPhone paging run. Replay eligible Sync requests only. Body
  // fetches had no timestamps and the phone did not report gesture times.
  const phone = fresh([8248, 8627, 8983])
  const grants = []
  for (const t of [
    29639, 29849, 30179, 30425, 31682, 31930, 32191, 32407, 32663, 32872, 33179, 33534, 39029, 39260,
  ]) {
    const page = phone.send(t)
    assert(!page.more)
    if (page.ids.length) {
      assert.equal(page.ids.length, 12)
      phone.ids.push(...page.ids)
      grants.push([t, phone.trial.synced.count])
    }
  }
  assert.deepEqual(grants, [
    [29849, 48],
    [33179, 60],
    [39260, 72],
  ])
  assert.equal(new Set(phone.ids).size, 72)
  const report = pagingReport(phone.trial)
  assert.equal(report.ready - phone.trial.started, 23983)
  assert.equal(report.events.filter((e) => e.note === 'Cooldown').length, 8)
  console.log('PASS iPhone paging trace, including a request series that spans the cooldown')
  const blocked = fresh()
  blocked.send(20000)
  interruptPaging(blocked.parent)
  blocked.send(20200)
  blocked.send(20450, 2, blocked.trial.synced.key, false)
  blocked.send(20700)
  blocked.send(21201)
  blocked.send(320000)
  blocked.send(320250)
  assert.equal(blocked.trial.synced.count, 36)
  blocked.send(321000, 1)
  assert.equal(blocked.trial.synced.count, 24)
  assert.equal(blocked.send(321250, 1).ids.length, 0)
  assert.equal(blocked.send(322000, 2).ids.length, 12)
  assert.equal(blocked.trial.synced.count, 36)
  console.log(
    'PASS measured three-day timing replay, isolated top controls, cooldown, no continuation cascade, interruption, expiry, replay, date limit and 72-item cap',
  )
}
