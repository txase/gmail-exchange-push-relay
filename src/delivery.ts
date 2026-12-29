// A quiet night can easily outlive the activity log's 50 requests.
// Keep a small, separate timeline for the phone in the folder trial.
import { all, get, sub, type Tag } from './codec.ts'

export const deliveryKey = 'inboxDelivery'
type Event = {
  time: number
  action: 'Google push' | 'Gmail' | 'Ping' | 'Inbox'
  note: string
  // Private cursor for matching the phone's next explicit request.
  awaiting?: string
}
function recent(kv: SyncKvStorage) {
  const since = Date.now() - 86400000
  return (kv.get<Event[]>(deliveryKey) ?? []).filter((row) => row.time >= since)
}
export function deliveryReport(kv: SyncKvStorage) {
  return recent(kv).map(({ time, action, note }) => ({ time, action, note }))
}
function save(kv: SyncKvStorage, rows: Event[], event: Event) {
  rows.unshift(event)
  kv.put(deliveryKey, rows.slice(0, 96))
}
export function deliveryEvent(kv: SyncKvStorage, action: Exclude<Event['action'], 'Inbox'>, note: string) {
  save(kv, recent(kv), { time: Date.now(), action, note })
}
function age(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return s + 's'
  if (s < 3600) return Math.floor(s / 60) + ' min'
  if (s < 86400) return Math.floor(s / 3600) + ' hr'
  return '1 day or more'
}

// Inspect only the actual Inbox page. Empty Sync repeats use a key
// supplied by the server, so they cannot demonstrate client receipt.
export function recordInbox(kv: SyncKvStorage, request: Tag | undefined, reply: Tag, checked: boolean) {
  const rows = recent(kv)
  const time = Date.now()
  const key = get(request, 'SyncKey')
  const status = get(reply, 'Status')
  const prior = rows.find((row) => row.awaiting)
  const accepted = prior && status === '1' && key === prior.awaiting
  if (accepted) prior.note += ' · Mail returned key after ' + age(time - prior.time)
  const adds = all(sub(reply, 'Commands'), 'Add').map((item) => sub(item, 'ApplicationData'))
  const replay = prior && prior.awaiting === get(reply, 'SyncKey')
  if (prior && (accepted || key === '0' || adds.length)) delete prior.awaiting
  if (status !== '1') return save(kv, rows, { time, action: 'Inbox', note: 'Sync status ' + status })
  if (!adds.length) {
    if (rows[0]?.action === 'Ping' || (checked && rows[0]?.action === 'Google push')) {
      const more = sub(reply, 'MoreAvailable') ? ' · more pending' : ''
      save(kv, rows, {
        time,
        action: 'Inbox',
        note: (checked ? 'Gmail checked' : 'Cached') + ' · 0 added' + more,
      })
    } else if (accepted || (prior && key === '0')) kv.put(deliveryKey, rows)
    return
  }
  const unread = adds.filter((data) => get(data, 'Read') === '0').length
  const latest = Math.max(...adds.map((data) => Date.parse(get(data, 'DateReceived'))))
  const note = [
    replay ? 'Retry' : 'Sync reply',
    adds.length + ' added',
    unread + ' unread',
    Number.isFinite(latest) && 'Newest age ' + age(time - latest),
  ]
    .filter(Boolean)
    .join(' · ')
  save(kv, rows, { time, action: 'Inbox', note, awaiting: get(reply, 'SyncKey') })
}
