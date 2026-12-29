// Only the Inbox can grow. The stored depth is a limit on Gmail IDs,
// independent of the smaller number of bodies rendered per Sync.
import { all, get, sub, type Tag } from './codec.ts'
import { add, latest, remove, type State, type Message, type Client } from './mail.ts'
import { matches } from './paging.ts'
import { gmail } from './google.ts'

export const initialDepth = 36
const step = 12
const cap = 500
const cooldown = 3000
export type History = {
  filter: number
  depth: number
  more: boolean
  generation: number
  updated: number
  lastGrant?: number
  grants: number
  // Which items are present only through the older-unread option.
  // Omitted for a full unread page, where another item could enter.
  extra?: number[]
  // Per-device revisions can exceed the shared pre-consent revision.
  consent?: string
  barrier?: number
}
export const inboxKey = (id: string) => 'inbox:' + id
export function filterOf(col?: Tag) {
  const fields = [...all(col, 'FilterType'), ...all(sub(col, 'Options'), 'FilterType')]
  if (!fields.length) return undefined
  if (
    fields.length !== 1 ||
    all(col, 'Options').length > 1 ||
    fields[0].page !== 0 ||
    !/^[0-5]$/.test(fields[0].value)
  )
    return -1
  return Number(fields[0].value)
}
export function cutoff(filter: number, now: number) {
  if (!filter) return ''
  if (filter === 5) {
    const date = new Date(now),
      day = date.getUTCDate()
    date.setUTCDate(1)
    date.setUTCMonth(date.getUTCMonth() - 1)
    const end = new Date(date)
    end.setUTCMonth(end.getUTCMonth() + 1, 0)
    date.setUTCDate(Math.min(day, end.getUTCDate()))
    return 'after:' + Math.floor(date.getTime() / 1000)
  }
  return 'after:' + (Math.floor(now / 1000) - [0, 1, 3, 7, 14][filter] * 86400)
}

// A candidate lives only until the next command on that same login.
// Losing it on eviction is safe. The granted depth and cooldown are durable.
export type Candidate = { at: number; key: string; filter: number; folder: string }
export type Signal = { at: number; prior?: Candidate; remember: (c: Candidate) => void }
export function observe(pending: Map<string, Candidate>, id: string, at = Date.now()): Signal {
  const prior = pending.get(id)
  pending.delete(id)
  return { at, prior, remember: (c) => pending.set(id, c) }
}
export function plan(
  s: State,
  c: Client,
  root: Tag | undefined,
  col: Tag | undefined,
  signal: Signal | undefined,
) {
  const folder = s.view ?? '2',
    key = get(col, 'SyncKey')
  const filter = filterOf(col) ?? s.history?.filter ?? 0
  if (filter < 0) throw Error('Unsupported history filter')
  const prev = s.history
  if (!prev || key === '0' || prev.filter !== filter) {
    s.history = {
      filter,
      depth: initialDepth,
      more: false,
      updated: 0,
      generation: -1,
      grants: 0,
      barrier: prev?.barrier,
      consent: prev?.consent,
      lastGrant: prev?.lastGrant,
    }
    return false
  }
  const h = prev
  const group = sub(root, 'Collections')
  if (
    !signal ||
    !h.more ||
    h.depth >= cap ||
    s.messages.length >= cap ||
    !root ||
    root.page !== 0 ||
    root.children.length !== 1 ||
    group?.page !== 0 ||
    group.children.length !== 1 ||
    !col ||
    get(col, 'CollectionId') !== folder ||
    !matches(col, filter) ||
    key !== String(c.keys[folder]) ||
    key !== String(c.delivered?.key) ||
    Number(key) <= 1 ||
    latest(s, folder) > Number(key) ||
    c.delivered?.ids.length !== s.messages.length ||
    (h.lastGrant !== undefined && signal.at - h.lastGrant < cooldown)
  )
    return false
  const { prior, at } = signal
  const gap = prior ? at - prior.at : Infinity
  if (
    !prior ||
    prior.folder !== folder ||
    prior.key !== key ||
    prior.filter !== filter ||
    gap < 100 ||
    gap > 500
  ) {
    signal.remember({ at, key, folder, filter })
    return false
  }
  h.depth = Math.min(h.depth + step, cap)
  h.grants++
  h.lastGrant = at
  h.updated = 0
  return true
}

type Listing = { messages?: { id: string }[]; resultSizeEstimate?: number; nextPageToken?: string }
async function list(token: string, count: number, query: string, flag?: string) {
  const params = new URLSearchParams({
    labelIds: 'INBOX',
    fields: 'messages(id),resultSizeEstimate,nextPageToken',
  })
  if (flag) params.append('labelIds', flag)
  if (query) params.set('q', query)
  const ids = new Set<string>()
  for (let page = 0; page < 2; page++) {
    const remaining = count - ids.size
    params.set('maxResults', String(remaining))
    const r = await gmail<Listing>(token, 'messages?' + params)
    if ((!r.messages && r.resultSizeEstimate !== 0) || (r.messages?.length ?? 0) > remaining)
      throw Error('Incomplete Inbox listing')
    for (const m of r.messages ?? []) {
      if (typeof m.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(m.id) || ids.has(m.id))
        throw Error('Shifting Inbox listing')
      ids.add(m.id)
    }
    if (!r.nextPageToken || ids.size === count) return [...ids]
    params.set('pageToken', r.nextPageToken)
  }
  throw Error('Partial Inbox listing')
}

// A read can remove an older item or make room for another one.
// Keep checking membership if the saved window predates this metadata.
export function affectsWindow(s: State, m: Message, older: boolean) {
  const h = s.history
  return (
    older &&
    !!h &&
    (!h.extra || h.extra.includes(m.created) || s.messages.filter((item) => !item.read).length >= 50)
  )
}

export function due(h: History, generation: number) {
  return h.generation !== generation || !h.updated || Date.now() - h.updated >= 10000
}
export async function refreshHistory(
  token: string,
  s: State,
  older: boolean,
  generation: number,
  resend = false,
) {
  const h = s.history!
  const query = cutoff(h.filter, Date.now())
  // Re-read a bounded prefix rather than retaining a cursor across arrivals.
  // One extra ID tells us whether another grant can reveal older mail.
  const [recent, unread, starred] = await Promise.all([
    list(token, Math.min(cap, h.depth + 1), query),
    list(token, Math.max(older ? 50 : 0, h.depth), query, 'UNREAD'),
    s.view ? list(token, h.depth, query, 'STARRED') : [],
  ])
  const ids = new Set(recent.slice(0, h.depth))
  if (older) for (const id of unread.slice(0, 50)) if (ids.size < cap) ids.add(id)
  const flags = new Set(unread),
    stars = new Set(starred)
  const existing = new Map(s.messages.map((m) => [m.remote, m]))
  for (const m of existing.values()) if (!ids.has(m.remote!)) remove(s, m)
  for (const remote of ids) {
    const m = existing.get(remote),
      read = !flags.has(remote),
      starred = stars.has(remote)
    if (!m) {
      const item: Message = add(s, { subject: '', body: '', file: 'none' }, s.view ?? '2', read, '')
      item.remote = remote
      if (s.view) Object.assign(item, { label: 'INBOX', starred })
    } else if (resend || m.read !== read || (s.view && m.starred !== starred)) {
      m.read = read
      if (s.view) m.starred = starred
      m.rev = ++s.rev
    }
  }
  if (older && unread.length < 50) {
    const head = new Set(recent.slice(0, h.depth))
    h.extra = s.messages.filter((m) => !head.has(m.remote!)).map((m) => m.created)
  } else delete h.extra
  h.more = recent.length > h.depth && ids.size < cap
  h.generation = generation
  h.updated = Date.now()
}
export function progress(s?: State) {
  const h = s?.history
  if (!h || !s) return
  return {
    filter: h.filter,
    depth: h.depth,
    count: s.messages.length,
    more: h.more,
    grants: h.grants,
    lastGrant: h.lastGrant,
    unread: s.messages.reduce((n, m) => n + Number(!m.read), 0),
  }
}
