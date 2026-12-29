import { all, get, sub, type Tag } from './codec.ts'
import type { ScrollRun } from './scroll.ts'

const lengthMs = 120000
const cap = 48
type Round = {
  start: number
  elapsed?: number
  filter?: number
  count: number
  samples: { ms: number; kind: number }[]
  capped?: boolean
}
export type Comparison = { top: Round; bottom?: Round; shapes: string[] }

export function markComparison(run: ScrollRun, action: string, now = Date.now()) {
  const c = run.comparison
  const next = (): Round => ({ start: now, filter: run.filter, count: run.synced.count, samples: [] })
  if (action === 'top') {
    if (!run.first || (c && c.bottom?.elapsed === undefined)) return false
    run.comparison = { top: next(), shapes: [] }
    return true
  }
  if (!c) return false
  if (action === 'bottom' && !c.bottom) {
    c.top.elapsed = Math.min(lengthMs, now - c.top.start)
    c.bottom = next()
    return true
  }
  if (action === 'finish' && c.bottom && c.bottom.elapsed === undefined) {
    c.bottom.elapsed = Math.min(lengthMs, now - c.bottom.start)
    return true
  }
  return false
}

function active(run: ScrollRun, now: number) {
  const c = run.comparison
  if (!c) return
  const r = c.bottom ?? c.top
  if (r.elapsed !== undefined || now - r.start >= lengthMs || now < r.start) return
  return { r, c }
}
function record(run: ScrollRun, now: number, shape: () => string) {
  const pair = active(run, now)
  if (!pair) return false
  const { r, c } = pair
  if (r.samples.length >= cap) {
    if (r.capped) return false
    r.capped = true
    return true
  }
  const text = shape().slice(0, 560)
  let kind = c.shapes.indexOf(text)
  if (kind < 0) kind = c.shapes.push(text) - 1
  r.samples.push({ ms: now - r.start, kind })
  return true
}

// Only decoded protocol constants and bounded numeric settings. Do not
// serialize XML, raw headers, IDs, keys, search terms or application data.
const settings = new Set([
  'GetChanges',
  'DeletesAsMoves',
  'WindowSize',
  'FilterType',
  'Conflict',
  'MIMESupport',
  'MIMETruncation',
  'Truncation',
  'Wait',
  'Limit',
  'Partial',
  'ConversationMode',
  'MaxItems',
  'HeartbeatInterval',
  'Type',
  'TruncationSize',
  'AllOrNone',
  'Preview',
])
function fields(n: Tag, depth = 0): string {
  if (depth > 3) return '…'
  const result: string[] = []
  for (const x of n.children.slice(0, 20)) {
    const name = x.name
    if (name === 'Commands') {
      const types = ['Add', 'Change', 'Delete', 'Fetch', 'SoftDelete']
      result.push(
        'Commands(' +
          types
            .filter((t) => sub(x, t))
            .map((t) => t + '×' + all(x, t).length)
            .join(',') +
          ')',
      )
    } else if (name === 'Supported') {
      result.push('Supported(' + x.children.length + ')')
    } else if (['BodyPreference', 'BodyPartPreference', 'Options'].includes(name)) {
      result.push(name + '(' + fields(x, depth + 1) + ')')
    } else if (['SyncKey', 'CollectionId', 'Class'].includes(name)) {
      result.push(name)
    } else if (settings.has(name) && (x.page === 0 || x.page === 17)) {
      const v = x.value === '' ? 'empty' : /^\d{1,9}$/.test(x.value) ? String(Number(x.value)) : 'other'
      result.push(name + '=' + v)
    } else result.push('?')
  }
  return result.join(',').slice(0, 380)
}

export function compareSync(
  run: ScrollRun,
  n: Tag | undefined,
  response: Tag,
  oldKey: number,
  bytes: number,
  multi: boolean,
  now = Date.now(),
) {
  return record(run, now, () => {
    const submitted = all(sub(n, 'Collections'), 'Collection')
    const position = submitted.findIndex((c) => get(c, 'CollectionId') === run.folder)
    const col = submitted[position]
    const returned = all(sub(response, 'Collections'), 'Collection').find(
      (c) => get(c, 'CollectionId') === run.folder,
    )
    if (!col && !returned) return 'Other demo Sync'
    const key = get(col, 'SyncKey')
    const keyType = !n ? 'repeat' : key === '0' ? 'init' : key === String(oldKey) ? 'current' : 'other'
    const parts = n?.children.filter((x) => x.name !== 'Collections')
    const global = n && parts?.length ? fields({ ...n, children: parts }) : ''
    const where = n ? 'folder ' + (position + 1) + '/' + submitted.length : 'empty request'
    const result = !returned
      ? 'no reply for folder'
      : get(returned, 'Status') !== '1'
        ? 'error'
        : run.synced.key === oldKey
          ? 'same key'
          : 'new key'
    const changes = sub(returned, 'Commands')?.children.length ?? 0
    const replies = sub(returned, 'Responses')?.children.length ?? 0
    const meta = [where, bytes + 'B', multi ? 'multipart' : '', keyType, global, col ? fields(col) : '']
      .filter(Boolean)
      .join(' ')
    return (
      meta +
      ' → ' +
      result +
      ', ' +
      changes +
      ' changes, ' +
      replies +
      ' replies' +
      (sub(returned, 'MoreAvailable') ? ' more' : '')
    )
  })
}
export function compareEvent(
  run: ScrollRun,
  event: 'FolderSync' | 'GetItemEstimate' | 'ItemOperations' | 'Search' | 'Ping',
  now = Date.now(),
) {
  return record(run, now, () => event)
}
