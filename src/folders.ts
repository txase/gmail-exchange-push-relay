import { all, get, sub, page, type Tag } from './codec.ts'
import {
  A,
  F,
  add,
  newState,
  newClient,
  remove,
  prefs,
  type State,
  type Message,
  type Client,
} from './mail.ts'
import { gmail } from './google.ts'
import { hash } from './credentials.ts'
import { Reader, viewRead } from './inbox.ts'
import type { FindUsage } from './find-cache.ts'

export type Folder = { id: string; name: string; parent: string; type: number; label: string }
export type Tree = { key: string; folders: Folder[] }
export type View = {
  matches?: import('./draft-match.ts').DraftBook
  state: State
  client: Client
  updated: number
  generation: number
}
// Older previews used a second ID for the default Inbox. Keep those
// bindings until the owner explicitly reloads that phone's Inbox.
export type Settings = {
  stableInbox?: boolean
  inboxPushOnly?: boolean
  device: string
  user: string
  version: string
  organize: boolean
  send: 'off' | 'self' | 'on'
  drafts: boolean
  // Keep tracked drafts across unrelated changes to trial permissions.
  draftVersion?: string
  limit: number
}
export const inboxFolder = (mode: Settings) => (mode.stableInbox ? '2' : 'p2')
export const Q = page(15)
export const valid = (v: string) => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(v)
export const folderKey = (f: string) => 'view:' + f
export const view = (email: string, f: string): View => ({
  state: { ...newState(), view: f, mailbox: email },
  client: f.startsWith('l') ? { ...newClient(), labelMoves: [] } : newClient(),
  updated: 0,
  generation: -1,
})
// Pre-upgrade label views could advance past an unreported removal.
// Reissue retained folder-local removals once, on the next visit. IDs
// are never reused. No item is removed from Gmail or another view.
export function upgradeLabel(v: View) {
  const { state: s, client: c } = v
  const id = s.view
  if (!id?.startsWith('l') || c.labelMoves !== undefined) return
  // Older records did not distinguish moved IDs from ordinary deliveries.
  c.labelMoves = [...s.messages, ...s.deleted].map((m) => m.id)
  const key = c.keys[id] ?? 1
  for (const d of s.deleted) if (d.rev <= key) d.rev = ++s.rev
  s.deleted.sort((a, b) => a.rev - b.rev)
  v.updated = 0
}
export const draftFolder = 'p3'
const fixed: Folder[] = [
  { id: '2', label: 'INBOX', name: 'Inbox', type: 2, parent: '0' },
  { id: draftFolder, label: 'DRAFT', name: 'Drafts', type: 3, parent: '0' },
  { id: 'p4', label: 'TRASH', name: 'Trash', type: 4, parent: '0' },
  { id: 'p5', label: 'SENT', name: 'Sent', type: 5, parent: '0' },
  { id: 'p6', label: 'ARCHIVE', name: 'Archive', type: 12, parent: '0' },
  { id: 'p7', label: 'STARRED', name: 'Starred', type: 12, parent: '0' },
  { id: 'p8', label: 'SPAM', name: 'Junk', type: 12, parent: '0' },
]
// Persist just an account-scoped code in activity. Resolve display
// names from the encrypted hierarchy only when the owner asks for them.
export function activityFolder(f: Folder, context: string) {
  if (f.id.startsWith('l'))
    return (
      'Label #' +
      hash(context + ':' + f.id)
        .slice(0, 8)
        .toUpperCase()
    )
  return fixed.find((x) => x.label === f.label)?.name ?? 'Folder group'
}
export function labelNames(tree: Tree, context: string) {
  const byId = new Map(tree.folders.map((f) => [f.id, f]))
  const names: Record<string, string> = {}
  for (const f of tree.folders) {
    if (!f.id.startsWith('l')) continue
    const path = [f.name]
    let parent = byId.get(f.parent)
    while (parent && path.length <= 16) {
      path.unshift(parent.name)
      parent = byId.get(parent.parent)
    }
    const code = activityFolder(f, context)
    names[code] = code in names ? '' : path.join('/')
  }
  return names
}
// Use history to target only the folders implicated by an authenticated
// event. Missing history, incomplete metadata or more pages trigger a
// conservative refresh of every open view instead of losing an event.
type Delta = { message?: { id?: string; labelIds?: string[] }; labelIds?: string[] }
type HistoryRow = {
  messagesAdded?: Delta[]
  messagesDeleted?: Delta[]
  labelsAdded?: Delta[]
  labelsRemoved?: Delta[]
}
export async function affected(token: string, from: string, inbox = '2') {
  if (!/^\d{1,24}$/.test(from)) return
  try {
    const page = await gmail<{ history?: HistoryRow[]; nextPageToken?: string }>(
      token,
      'history?startHistoryId=' +
        from +
        '&maxResults=64&fields=nextPageToken,history(messagesAdded(message(labelIds)),messagesDeleted(message(labelIds)),labelsAdded(message(id,labelIds),labelIds),labelsRemoved(message(id,labelIds),labelIds))',
    )
    if (page.nextPageToken || !page.history?.length) return
    const result = new Set<string>()
    const reads = new Map<string, boolean>()
    let onlyReads = true
    for (const row of page.history) {
      if (row.messagesAdded?.length || row.messagesDeleted?.length) onlyReads = false
      // The current labels alone cannot identify a label just removed.
      if (row.labelsRemoved?.some((change) => !change.labelIds?.length)) return
      const events = [
        ...(row.messagesAdded ?? []),
        ...(row.messagesDeleted ?? []),
        ...(row.labelsAdded ?? []),
        ...(row.labelsRemoved ?? []),
      ]
      if (!events.length) return
      for (const delta of events) {
        const labels = delta.message?.labelIds
        if (!labels?.length) return
        // Only a complete, unambiguous UNREAD event can match a local
        // read. A move, star, new message or reversal still needs a check.
        const id = delta.message?.id
        const read = row.labelsRemoved?.includes(delta) === true
        if (
          !id ||
          delta.labelIds?.length !== 1 ||
          delta.labelIds[0] !== 'UNREAD' ||
          labels.includes('UNREAD') === read ||
          (reads.has(id) && reads.get(id) !== read)
        )
          onlyReads = false
        else reads.set(id, read)
        const union = [...labels, ...(delta.labelIds ?? [])]
        for (const label of union) {
          const f = fixed.find((x) => x.label === label)
          if (f) result.add(f.label === 'INBOX' ? inbox : f.id)
          else if (valid(label)) result.add('l' + hash(label).slice(0, 18))
        }
        if (
          !labels.includes('INBOX') ||
          delta.labelIds?.some((x) => ['INBOX', 'TRASH', 'SENT', 'SPAM', 'DRAFT'].includes(x))
        )
          result.add('p6')
      }
    }
    return { folders: result, reads: onlyReads && reads.size ? reads : undefined }
  } catch {
    return
  }
}
export async function directory(token: string, inbox = '2'): Promise<Tree> {
  const r = await gmail<{ labels: { id: string; name: string; type: string }[] }>(
    token,
    'labels?fields=labels(id,name,type)',
  )
  const folders = fixed.map((f) => (f.label === 'INBOX' ? { ...f, id: inbox } : f))
  const custom = r.labels
    .filter((l) => l.type === 'user' && valid(l.id) && l.name && !/[\x00-\x1f]/.test(l.name))
    .sort((a, b) => a.name.localeCompare(b.name))
  const paths = new Map<string, string>()
  for (const l of custom) paths.set(l.name, 'l' + hash(l.id).slice(0, 18))
  const done = new Set<string>()
  function append(path: string, label: string): string {
    if (!path || path.split('/').length > 16 || folders.length >= 207) return '0'
    const id = paths.get(path) ?? 'v' + hash(path).slice(0, 18)
    if (done.has(id)) return id
    const i = path.lastIndexOf('/')
    const parent =
      i < 0 ? '0' : append(path.slice(0, i), custom.find((x) => x.name === path.slice(0, i))?.id ?? '')
    let name = path.slice(i + 1).slice(0, 128) || 'Label'
    if (parent === '0' && fixed.some((f) => f.name.toLowerCase() === name.toLowerCase())) name += ' (Gmail)'
    if (folders.length >= 207) return '0'
    folders.push({ id, name, type: 12, parent, label })
    done.add(id)
    return id
  }
  for (const l of custom) append(l.name, l.id)
  return { folders, key: hash(JSON.stringify(folders)).slice(0, 16) }
}
export function folderSync(key: string, old: Tree | undefined, next: Tree) {
  // The standard Gmail hierarchy is key 1 with the single default Inbox.
  // An upgrade can add the other folders without replacing the Inbox.
  const standard = key === '1' && next.folders.some((f) => f.id === '2' && f.label === 'INBOX')
  if (!standard && key !== '0' && key !== old?.key && key !== next.key) return F('FolderSync', F('Status', 9))
  const prior = standard ? [fixed[0]] : key === '0' ? [] : key === next.key ? next.folders : old!.folders
  const events: Tag[] = []
  for (const f of [...prior].reverse())
    if (!next.folders.some((x) => x.id === f.id)) events.push(F('Delete', F('ServerId', f.id)))
  for (const f of next.folders) {
    const prev = prior.find((x) => x.id === f.id)
    if (prev && prev.name === f.name && prev.parent === f.parent) continue
    events.push(
      F(
        prev ? 'Update' : 'Add',
        F('ServerId', f.id),
        F('ParentId', f.parent),
        F('DisplayName', f.name),
        F('Type', f.type),
      ),
    )
  }
  return F(
    'FolderSync',
    F('Status', 1),
    F('SyncKey', next.key),
    F('Changes', F('Count', events.length), ...events),
  )
}
function expression(label: string) {
  return label === 'ARCHIVE' ? '-in:inbox -in:sent -in:drafts -in:spam -in:trash' : ''
}
export async function listing(token: string, label: string, max: number, flag = '', query = '') {
  return (await listPage(token, label, max, flag, query)).ids
}
export async function listPage(
  token: string,
  label: string,
  max: number,
  flag = '',
  query = '',
  withThreads = false,
) {
  const params = new URLSearchParams({
    maxResults: String(max),
    fields: (withThreads ? 'messages(id,threadId)' : 'messages(id)') + ',resultSizeEstimate,nextPageToken',
  })
  if (label === 'TRASH' || label === 'SPAM') params.set('includeSpamTrash', 'true')
  if (label && label !== 'ARCHIVE') params.append('labelIds', label)
  if (flag && flag !== label) params.append('labelIds', flag)
  const q = [expression(label), query].filter(Boolean).join(' ')
  if (q) params.set('q', q)
  const r = await gmail<{
    messages?: { id: string; threadId?: string }[]
    resultSizeEstimate?: number
    nextPageToken?: string
  }>(token, 'messages?' + params)
  if (!r.messages && r.resultSizeEstimate !== 0) throw Error('Incomplete listing')
  const ids = (r.messages ?? []).map((m) => m.id)
  if (ids.length > max || ids.some((id) => !valid(id))) throw Error('Invalid listing')
  const threads = new Map<string, string>()
  if (withThreads)
    for (const m of r.messages ?? []) if (m.threadId && valid(m.threadId)) threads.set(m.id, m.threadId)
  return { ids: [...new Set(ids)], more: !!r.nextPageToken, threads }
}
export function insert(s: State, label: string, id: string, read: boolean, starred: boolean, draft?: string) {
  const m: Message = add(s, { subject: '', body: '', file: 'none' }, s.view, read)
  Object.assign(m, { remote: id, label, starred, draft })
  return m
}
export async function refreshView(
  token: string,
  v: View,
  f: Folder,
  limit: number,
  older: boolean,
  generation: number,
) {
  const s = v.state
  const drafts = new Map<string, string>()
  let ids: string[] = [],
    unread: string[] = [],
    starred: string[] = []
  if (f.label === 'DRAFT') {
    const r = await gmail<{
      drafts?: { id: string; message: { id: string } }[]
      resultSizeEstimate?: number
    }>(token, 'drafts?maxResults=' + limit + '&fields=drafts(id,message(id)),resultSizeEstimate')
    if (!r.drafts && r.resultSizeEstimate !== 0) throw Error('Incomplete draft list')
    for (const d of r.drafts ?? []) if (valid(d.id) && valid(d.message.id)) drafts.set(d.message.id, d.id)
    // A list can briefly return the exact revision just replaced by
    // drafts.update. Ignore only that revision, never a new web edit.
    for (const m of s.messages) {
      if (!m.previousDraftRevision && !m.replacedDrafts?.length) continue
      if (!m.draftSavedAt || Date.now() - m.draftSavedAt >= 60000) {
        delete m.previousDraftRevision
        delete m.initialDraftRevision
        delete m.replacedDrafts
      } else {
        for (const old of [m.previousDraftRevision, m.initialDraftRevision, ...(m.replacedDrafts ?? [])])
          if (old && m.draft && drafts.get(old) === m.draft) drafts.delete(old)
      }
    }
    ids = [...drafts.keys()]
  } else if (f.label) {
    const extra = older && f.label === 'INBOX'
    ;[ids, unread, starred] = await Promise.all([
      listing(token, f.label, limit),
      listing(token, f.label, extra ? Math.max(limit, 50) : limit, 'UNREAD'),
      listing(token, f.label, limit, 'STARRED'),
    ])
    if (extra) ids = [...new Set([...ids, ...unread.slice(0, 50)])]
    if (f.label === 'STARRED') starred = ids
  }
  // Gmail lists newest first. A previously synced Sent folder can acquire
  // both new arrivals and older backfill when the window grows. Only the
  // leading new IDs can be arrivals. Leave initial imports untouched.
  const arrivals = new Set<string>()
  if (f.label === 'SENT' && v.updated) {
    const previous = new Set(s.messages.map((m) => m.remote))
    for (const id of ids) {
      if (previous.has(id)) break
      arrivals.add(id)
    }
  }
  const keep = new Set(ids)
  for (const m of [...s.messages]) {
    if (keep.has(m.remote!)) continue
    // An immediate drafts.list can lag a confirmed save. Defer a missing
    // entry briefly, but honor a different revision of the same draft.
    if (
      f.label === 'DRAFT' &&
      m.draft &&
      m.draftSavedAt &&
      Date.now() - m.draftSavedAt < 60000 &&
      ![...drafts.values()].includes(m.draft)
    )
      continue
    remove(s, m)
  }
  for (const id of ids.reverse()) {
    const m = s.messages.find((x) => x.remote === id)
    const gmailRead = !unread.includes(id)
    const read = m ? viewRead(m, gmailRead) : gmailRead
    const star = starred.includes(id)
    if (!m) {
      const added = insert(s, f.label, id, read, star, drafts.get(id))
      if (arrivals.has(id)) added.newSent = true
    } else if (m.read !== read || m.starred !== star) {
      m.read = read
      m.starred = star
      m.rev = ++s.rev
    }
  }
  v.generation = generation
  v.updated = Date.now()
}
export function delivered(v: View, id: string) {
  const c = v.client,
    s = v.state
  const m = s.messages.find((m) => m.id === id)
  if (m?.label === 'DRAFT' && m.draft && m.created === m.rev && c.draftAdds?.includes(id)) return m
  return m &&
    c.delivered?.key === c.keys[s.view!] &&
    c.delivered?.ids.includes(id) &&
    m.rev <= c.keys[s.view!]
    ? m
    : undefined
}
export type MailSearch = {
  usage?: FindUsage
  ids: string[]
  when: number
  folder: string
  // Find issues a ServerId in a real folder for each returned result.
  // Only those positions can be fetched, and only in their issued folder.
  collections?: Record<number, string>
  // New Find entries remember only IDs actually issued to this phone.
  issued?: Record<number, string>
  more?: boolean
  attachments?: number[]
}
export const searchLifetime = 300000
export function rememberSearch(cache: SyncKvStorage, key: string, entry: MailSearch) {
  cache.put(key, entry)
  const old = [...cache.list<MailSearch>({ prefix: 'search:' })].sort((a, b) => b[1].when - a[1].when)
  for (const [k] of old.slice(6)) cache.delete(k)
}
export async function search(n: Tag, token: string, tree: Tree, email: string, cache: SyncKvStorage) {
  const store = sub(n, 'Store'),
    query = sub(store, 'Query'),
    opt = sub(store, 'Options')
  const fail = (status: number) => Q('Search', Q('Status', 1), Q('Response', Q('Store', Q('Status', status))))
  if (get(store, 'Name').toLowerCase() !== 'mailbox' || !query) return fail(2)
  const terms: string[] = []
  const folders: string[] = []
  function parse(x: Tag): boolean {
    if (['Query', 'And'].includes(x.name)) return x.children.every(parse)
    if (x.name === 'Class') return x.value === 'Email'
    if (x.name === 'CollectionId') {
      folders.push(x.value)
      return true
    }
    if (x.name === 'FreeText') {
      const q = x.value.trim()
      if (!q || q.length > 240 || /[\x00-\x1f]/.test(q)) return false
      terms.push('"' + q.replace(/["\\]/g, ' ') + '"')
      return true
    }
    if (['GreaterThan', 'LessThan'].includes(x.name) && sub(x, 'DateReceived')) {
      const t = Date.parse(get(x, 'Value'))
      if (!Number.isFinite(t)) return false
      terms.push((x.name === 'GreaterThan' ? 'after:' : 'before:') + Math.floor(t / 1000))
      return true
    }
    return false
  }
  if (!parse(query) || !terms.length || folders.length > 1) return fail(2)
  const scope = tree.folders.find((f) => f.id === folders[0])
  if (folders.length && !scope?.label) return fail(2)
  const range = get(opt, 'Range', '0-3')
  if (!/^\d{1,4}-\d{1,4}$/.test(range)) return fail(11)
  const [start, end] = range.split('-').map(Number)
  if (start > end || start >= 100) return fail(11)
  const label = scope?.label ?? ''
  const cacheKey = hash(JSON.stringify([label, terms])).slice(0, 16)
  const folder = 's' + cacheKey
  let entry = cache.get<MailSearch>('search:' + folder)
  if (!entry || entry.when < Date.now() - searchLifetime || sub(opt, 'RebuildResults')) {
    const ids = await listing(token, label, 100, '', terms.join(' '))
    entry = { ids, when: Date.now(), folder: 's' + hash(JSON.stringify([folder, ids])).slice(0, 16) }
    rememberSearch(cache, 'search:' + folder, entry)
  }
  const selected = entry.ids.slice(start, Math.min(start + 4, end + 1))
  const reader = new Reader(async () => token)
  const out: Tag[] = []
  for (let i = 0; i < selected.length; i++) {
    const m = searchMessage(entry, start + i)
    const app = await reader.content(m, { ...prefs(opt), limit: Math.min(16384, prefs(opt).limit) }, email)
    out.push(
      Q(
        'Result',
        A('Class', 'Email'),
        Q('LongId', m.id),
        A('CollectionId', scope?.id ?? tree.folders.find((f) => f.label === 'INBOX')!.id),
        Q('Properties', ...app),
      ),
    )
  }
  return Q(
    'Search',
    Q('Status', 1),
    Q(
      'Response',
      Q(
        'Store',
        Q('Status', 1),
        ...out,
        out.length ? Q('Range', start + '-' + (start + out.length - 1)) : undefined,
        Q('Total', entry.ids.length),
      ),
    ),
  )
}
export function searchMessage(entry: MailSearch, index: number): Message {
  return {
    id: entry.issued?.[index] ?? entry.folder + ':' + (index + 1),
    folder: entry.folder,
    created: index + 1,
    rev: index + 1,
    label: 'SEARCH',
    findFolder: entry.collections?.[index],
    remote: entry.ids[index],
    date: '',
    subject: '',
    body: '',
    file: 'none',
    read: false,
  }
}
