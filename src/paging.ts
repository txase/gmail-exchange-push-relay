// A synthetic-only, bounded test of the two closely spaced Sync requests
// observed on the phone. A retry or background sync can still look like a pull.
import { get, sub, type Tag } from './codec.ts'
import type { ScrollRun } from './scroll.ts'

const settle = 15000
const duration = 5 * 60000
const cooldown = 3000
const maximum = 72
export type Pager = {
  limit: number
  ready?: number
  candidate?: number
  lastGrant?: number
  events: { at: number; note: string }[]
  skipped?: number
}
export function pager(): Pager {
  return { limit: 36, events: [] }
}
function event(p: Pager, at: number, note: string) {
  if (p.events.length === 96) {
    p.events.splice(16, 1)
    p.skipped = (p.skipped ?? 0) + 1
  }
  p.events.push({ at, note })
}
export function interruptPaging(run: ScrollRun | undefined) {
  const p = run?.paging?.pager
  if (p?.candidate === undefined) return false
  delete p.candidate
  return true
}
export function pagingReport(child?: ScrollRun) {
  const p = child?.pager
  if (!child || !p) return
  return {
    discovered: !!child.discovered,
    ready: p.ready,
    expires: p.ready === undefined ? undefined : p.ready + duration,
    filter: child.filter,
    current: child.synced.count,
    limit: p.limit,
    fetches: child.fetches,
    events: p.events.map((e) => ({ ms: e.at - child.started, note: e.note })),
    skipped: p.skipped ?? 0,
  }
}

// Match the request pattern measured on the phone. The synthetic test
// requires three days. Gmail requires an explicit match to the current
// date range. Callers separately check the single-folder envelope.
export function matches(n: Tag, filter = 2) {
  const names = (t: Tag | undefined) => t?.children.map((x) => x.name).join(' ')
  const opt = sub(n, 'Options')
  const body = sub(opt, 'BodyPreference')
  return (
    n.page === 0 &&
    names(n) === 'SyncKey CollectionId GetChanges WindowSize Options' &&
    get(n, 'GetChanges') === '' &&
    get(n, 'WindowSize') === '25' &&
    names(opt) === 'FilterType MIMETruncation Conflict MIMESupport BodyPreference' &&
    get(opt, 'FilterType') === String(filter) &&
    get(opt, 'MIMETruncation') === '1' &&
    get(opt, 'Conflict') === '0' &&
    get(opt, 'MIMESupport') === '0' &&
    body?.page === 17 &&
    names(body) === 'Type TruncationSize' &&
    get(body, 'Type') === '1' &&
    get(body, 'TruncationSize') === '500'
  )
}
export function pagingSync(child: ScrollRun, col: Tag, solo: boolean, now: number) {
  const p = child.pager!
  const prior = p.candidate
  delete p.candidate
  if (!p.ready || p.limit >= maximum || now >= p.ready + duration) return
  if (
    child.synced.count !== p.limit ||
    child.filter !== 2 ||
    get(col, 'SyncKey') !== String(child.synced.key)
  )
    return
  if (!solo || !matches(col)) {
    if (!sub(col, 'Commands')) event(p, now, 'Different request')
    return
  }
  if (now < p.ready) {
    event(p, now, 'Warm-up')
    return
  }
  if (p.lastGrant !== undefined && now - p.lastGrant < cooldown) {
    event(p, now, 'Cooldown')
    return
  }
  const gap = prior === undefined ? Infinity : now - prior
  if (gap >= 100 && gap <= 500) {
    p.limit = Math.min(maximum, p.limit + 12)
    p.lastGrant = now
    event(p, now, 'Pair ' + gap + ' ms · allow through ' + p.limit)
  } else {
    p.candidate = now
    event(p, now, 'Single Sync')
  }
}
export function pagingDelivery(child: ScrollRun, now: number, from: number, to: number) {
  const p = child.pager!
  if (to !== from) {
    event(p, now, to > from ? 'Sent ' + (from + 1) + '–' + to : 'Range reduced to ' + to)
    if (to === 36 && p.ready === undefined) {
      p.ready = now + settle
      event(p, now, 'Wait 15 s')
    }
  }
}
