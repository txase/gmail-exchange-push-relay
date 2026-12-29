import { pager, pagingSync, pagingDelivery, pagingReport, type Pager } from './paging.ts'
import type { Comparison } from './compare.ts'
// Synthetic mailbox only. The numbered items are computed, never inserted
// into the demo Inbox, its 24-item limit, or the Gmail data path.
import { get, sub, all, type Tag } from './codec.ts'
import { A, F, G, basic, content, prefs, type Client, type Message, type Pref, type State } from './mail.ts'

const total = 120
const pageSize = 12
const ageLimits = [total, 24, 72, total, total, total]
type Position = { key: number; count: number }
type Sample = {
  at: number
  event: string
  filter?: number
  window?: number
  range?: string
  fetches?: number
  more?: boolean
  replay?: boolean
}
export type ScrollRun = {
  user: string
  device: string
  folder: string
  started: number
  discovered?: number
  first?: number
  finished?: number
  firstMinute: number
  furthest: number
  pages: number
  fetches: number
  filter?: number
  lastWindow?: number
  synced: Position
  previous?: Position
  comparison?: Comparison
  paging?: ScrollRun
  pager?: Pager
  samples: Sample[]
}
export function beginScroll(user: string, device: string): ScrollRun {
  return {
    user,
    device,
    folder: 't' + crypto.randomUUID().replaceAll('-', '').slice(0, 14),
    started: Date.now(),
    firstMinute: 0,
    furthest: 0,
    pages: 0,
    fetches: 0,
    synced: { key: 0, count: 0 },
    samples: [],
  }
}
export function beginPaging(run: ScrollRun) {
  if (run.paging || !run.first || (run.comparison && run.comparison.bottom?.elapsed === undefined))
    return false
  const child = beginScroll(run.user, run.device)
  child.pager = pager()
  run.paging = child
  return true
}
function ageLimit(run: ScrollRun, filter?: number) {
  return Math.min(ageLimits[filter ?? 0], run.pager?.limit ?? total)
}
export function scrollReport(run?: ScrollRun) {
  if (!run) return null
  // Do not export device IDs or the protocol requests.
  return {
    sampled: Date.now(),
    user: run.user,
    started: run.started,
    discovered: run.discovered,
    first: run.first,
    finished: run.finished,
    firstMinute: run.firstMinute,
    furthest: run.furthest,
    pages: run.pages,
    fetches: run.fetches,
    filter: run.filter,
    available: ageLimits[run.filter ?? 0],
    current: run.synced.count,
    samples: run.samples,
    comparison: run.comparison,
    paging: pagingReport(run.paging),
  }
}
function sample(run: ScrollRun, event: string, data: Omit<Sample, 'event' | 'at'> = {}) {
  run.samples.push({ at: Date.now(), event, ...data })
  // Preserve the beginning of the run and the latest observations.
  if (run.samples.length > 200) run.samples.splice(12, run.samples.length - 200)
}
// Record only the occurrence of a Search on this demo login. A query
// might contain private text even when no real mailbox is connected.
export function noteScrollSearch(run: ScrollRun) {
  sample(run, 'Demo Search attempt')
}
export function scrollFolders(n: Tag, state: State, run?: ScrollRun) {
  const key = get(n, 'SyncKey')
  // A folder key records both virtual folder IDs, so even a lost
  // FolderSync response can be repeated after a start or stop.
  const old: string[] = /^(?:t[0-9a-f]{14}){1,2}$/.test(key) ? key.match(/t[0-9a-f]{14}/g)! : []
  const root = basic('FolderSync', old.length ? F('FolderSync', F('SyncKey', 1)) : n, state)
  const changes = sub(root, 'Changes')
  if (!changes) return root
  const views = run ? (run.paging ? [run, run.paging] : [run]) : []
  for (const id of old)
    if (!views.some((v) => v.folder === id)) changes.children.push(F('Delete', F('ServerId', id)))
  for (const view of views) {
    if (!old.includes(view.folder))
      changes.children.push(
        F(
          'Add',
          F('ServerId', view.folder),
          F('ParentId', 0),
          F('DisplayName', view.pager ? 'Paging Test' : 'Scroll Test'),
          F('Type', 12),
        ),
      )
    view.discovered ??= Date.now()
    sample(view, 'FolderSync')
  }
  if (views.length) sub(root, 'SyncKey')!.value = views.map((v) => v.folder).join('')
  sub(changes, 'Count')!.value = String(changes.children.length - 1)
  return root
}

function number(i: number) {
  return String(i).padStart(3, '0')
}
function message(run: ScrollRun, i: number): Message {
  const index = number(i)
  return {
    id: run.folder + ':' + i,
    folder: run.folder,
    rev: i,
    created: i,
    date: new Date(run.started - 60000 - (i - 1) * 3600000).toISOString(),
    subject: run.pager ? 'Page ' + index + ' of 072' : 'Scroll ' + index + ' of 120',
    body: run.pager
      ? 'Read-only paging experiment. Keep messages closed during the test. Watch the last number in the folder.'
      : 'Synthetic message ' +
        index +
        '. Leave this list untouched for one minute, then scroll toward 120. No reply is needed.\n\n' +
        'This message is part of a read-only Mail Relay experiment. The relay records page and body requests. It cannot see your gestures.\n\n' +
        'The remaining text lets the relay distinguish a short preview from an additional request for the full message. Mail may request it automatically. '.repeat(
          4,
        ) +
        '\n\nEnd of test message ' +
        index +
        '.',
    read: true,
    file: 'none',
  }
}
function lookup(run: ScrollRun, id: string) {
  if (!id.startsWith(run.folder + ':')) return
  const i = Number(id.slice(run.folder.length + 1))
  if (!Number.isInteger(i) || i < 1 || i > run.synced.count || id !== run.folder + ':' + i) return
  return message(run, i)
}
function requestedFilter(col: Tag, fallback?: number) {
  const filter = sub(sub(col, 'Options'), 'FilterType') ?? sub(col, 'FilterType')
  if (!filter) return fallback
  return /^[0-5]$/.test(filter.value) ? Number(filter.value) : -1
}

export function scrollEstimate(run: ScrollRun, n: Tag, root: Tag) {
  const cols = all(sub(n, 'Collections'), 'Collection')
  const responses = all(root, 'Response')
  let used = false
  for (const [i, col] of cols.entries()) {
    if (get(col, 'CollectionId') !== run.folder) continue
    const filter = requestedFilter(col, run.filter)
    const key = get(col, 'SyncKey')
    const count =
      key === '0'
        ? 0
        : key === String(run.synced.key)
          ? run.synced.count
          : run.previous?.key === Number(key)
            ? run.previous.count
            : undefined
    const valid = count !== undefined && filter !== -1
    responses[i].children = [
      G('Status', valid ? 1 : 4),
      G(
        'Collection',
        G('CollectionId', run.folder),
        G('Estimate', valid ? Math.abs(ageLimit(run, filter) - count!) : 0),
      ),
    ]
    sample(run, 'Estimate', { filter })
    used = true
  }
  return used
}

// Generate requested bodies in a temporary state only. No generated item
// can be passed to the regular MoveItems, Delete or Change handlers.
export function scrollItems(run: ScrollRun, n: Tag, state: State) {
  const messages: Message[] = []
  for (const fetch of all(n, 'Fetch').slice(0, 12)) {
    if (get(fetch, 'CollectionId') !== run.folder || sub(fetch, 'FileReference')) continue
    const m = lookup(run, get(fetch, 'ServerId'))
    if (m) messages.push(m)
  }
  if (!messages.length) return state
  run.fetches += messages.length
  sample(run, 'ItemOperations', { fetches: messages.length })
  return { ...state, messages: [...state.messages, ...messages] }
}

export function scrollPage(
  run: ScrollRun,
  client: Client,
  col: Tag,
  globalWindow: number,
  solo = false,
  now = Date.now(),
): Tag {
  const f = run.folder
  const k = get(col, 'SyncKey')
  const filter = requestedFilter(col, k === '0' ? undefined : run.filter)
  const implicit = col.children.length === 2 && !sub(col, 'Options') && !globalWindow
  const window = Number(get(col, 'WindowSize', String(globalWindow || (implicit && run.lastWindow) || 100)))
  const take = Math.min(pageSize, window, globalWindow || pageSize)
  const respond = (status: number, key: number, ...rest: (Tag | undefined)[]) =>
    A('Collection', A('SyncKey', key), A('CollectionId', f), A('Status', status), ...rest)
  const fail = (status: number) => {
    if (run.pager) delete run.pager.candidate
    sample(run, 'Sync status ' + status)
    return respond(status, 0)
  }
  if (filter === -1 || !Number.isSafeInteger(take) || take < 1 || !Number.isSafeInteger(window))
    return fail(13)
  run.lastWindow = window
  const opt = sub(col, 'Options')
  const ops = sub(col, 'Commands')?.children ?? []
  if (ops.length > 24) return fail(13)
  const preference: Pref = opt && sub(opt, 'BodyPreference') ? prefs(opt) : (client.prefs[f] ?? prefs(opt))
  if (k === '0') {
    if (run.pager) delete run.pager.candidate
    run.synced = { key: run.synced.key + 1, count: 0 }
    run.previous = undefined
    client.keys[f] = run.synced.key
    client.prefs[f] = preference
    run.filter = filter
    sample(run, 'Handshake', { filter })
    return respond(1, run.synced.key)
  }
  const replay = !!run.previous && String(run.previous.key) === k
  if (!replay && String(run.synced.key) !== k) return fail(3)
  const from = replay ? run.previous! : run.synced
  if (run.pager) pagingSync(run, col, solo, now)
  const max = ageLimit(run, filter)
  const delta = max - from.count
  const amount = get(col, 'GetChanges') === '0' ? 0 : Math.min(take, Math.abs(delta))
  const to = from.count + Math.sign(delta) * amount
  if (replay && (to !== run.synced.count || filter !== run.filter)) return fail(3)
  const responses: Tag[] = []
  const commands: Tag[] = []
  let fetched = 0
  const budget = { left: 200000 }
  for (const op of ops) {
    const id = get(op, 'ServerId')
    const m = lookup(run, id)
    if (op.name === 'Fetch' && m) {
      responses.push(
        A(
          'Fetch',
          A('ServerId', id),
          A('Status', 1),
          A('ApplicationData', ...content(m, preference, budget)),
        ),
      )
      fetched++
    } else if (op.name === 'Add') responses.push(A('Add', A('ClientId', get(op, 'ClientId')), A('Status', 6)))
    else if (['Change', 'Delete', 'Fetch'].includes(op.name))
      responses.push(A(op.name, A('ServerId', id), A('Status', 6)))
  }
  for (let i = from.count + 1; i <= to; i++) {
    const m = message(run, i)
    // Deliberately send a short preview to observe subsequent body fetches.
    const preview = { ...preference, limit: Math.min(384, preference.limit) }
    commands.push(A('Add', A('ServerId', m.id), A('ApplicationData', ...content(m, preview, budget))))
  }
  for (let i = from.count; i > to; i--) commands.push(A('SoftDelete', A('ServerId', f + ':' + i)))
  const more = !!amount && to !== max
  if (!replay && amount) {
    run.previous = from
    run.synced = { key: from.key + 1, count: to }
    if (run.pager) pagingDelivery(run, now, from.count, to)
  }
  run.filter = filter
  client.keys[f] = run.synced.key
  client.prefs[f] = preference
  if (to > from.count && !replay) {
    run.first ??= now
    if (now - run.first < 60000) run.firstMinute = Math.max(run.firstMinute, to)
    if (to === total) run.finished ??= now
    run.furthest = Math.max(run.furthest, to)
    run.pages++
  }
  run.fetches += fetched
  const range =
    to > from.count
      ? number(from.count + 1) + '–' + number(to)
      : to < from.count
        ? number(from.count) + '–' + number(to + 1)
        : undefined
  sample(run, to > from.count ? 'Page' : to < from.count ? 'Aged out' : fetched ? 'Fetch' : 'Sync', {
    filter,
    window: sub(col, 'WindowSize') || globalWindow ? window : undefined,
    range,
    more,
    replay,
    fetches: fetched,
  })
  return respond(
    1,
    run.synced.key,
    responses.length ? A('Responses', ...responses) : undefined,
    more ? A('MoreAvailable') : undefined,
    commands.length ? A('Commands', ...commands) : undefined,
  )
}
