import { hostname } from './site.ts'
import { Buffer } from 'node:buffer'
import { page, all, sub, get, wire, multipart, wbxml, type Tag, type Source } from './codec.ts'

import { pdf } from './fixture.ts'
import { base64, mimeMessage, prefix } from './mime.ts'
export const A = page(0),
  E = page(2),
  M = page(5),
  G = page(6),
  F = page(7),
  P = page(13),
  V = page(14),
  B = page(17),
  S = page(18),
  I = page(20)
export const address = 'demo@' + hostname
export const folders: Record<string, string> = {
  '2': 'Inbox',
  '3': 'Drafts',
  '4': 'Deleted Items',
  '5': 'Sent Items',
}
export const known = (f: string) => Object.hasOwn(folders, f)
export const fileSizes = {
  none: 0,
  txt: 1024,
  pdf: pdf.length,
  small: 1024 * 1024,
  large: 10 * 1024 * 1024,
  stress: 25 * 1024 * 1024,
}
export type Draft = { subject: string; body: string; file: keyof typeof fileSizes }
export type Message = Draft & {
  findFolder?: string
  findLabel?: string
  remote?: string
  label?: string
  starred?: boolean
  // Only a new Sent arrival may start a folder-local read override.
  newSent?: true
  sentAsRead?: true
  draft?: string
  draftSavedAt?: number
  previousDraftRevision?: string
  initialDraftRevision?: string
  replacedDrafts?: string[]
  id: string
  date: string
  read: boolean
  folder: string
  created: number
  rev: number
}
export type State = {
  mailbox?: string
  view?: string
  history?: import('./history.ts').History
  flagsTracked?: boolean
  rev: number
  messages: Message[]
  deleted: { folder: string; id: string; rev: number }[]
  floor: number
}
export type Pref = { type: number; limit: number; allOrNone: boolean }
export type Client = {
  keys: Record<string, number>
  prefs: Record<string, Pref>
  heartbeat?: number
  folders?: string[]
  lastSync?: string[]
  scrollRefresh?: boolean
  // MoveItems returns a destination ID before a Sync page delivers it.
  // Keep these across a key-zero handshake until the phone catches up.
  labelMoves?: string[]
  // A successful Add reply delivers a draft ID even in an upload-only
  // Sync or when earlier changes use all the slots in a page.
  draftAdds?: string[]
  // Folder-local ServerId and exact revision confirmed by this login.
  // A later Gmail edit gets a new revision, even on the same message.
  readAcks?: Record<string, { rev: number; key: number; flag: boolean }>
  // Read changes reorder a paged Inbox. Remember the delivery set at
  // both sides of the last page so a retry remains an Add or a Change.
  delivered?: { key: number; ids: string[]; previous: number; before: string[] }
}
export const newState = (): State => ({ rev: 1, messages: [], deleted: [], floor: 1 })
export const newClient = (): Client => ({ keys: {}, prefs: {} })
export function confirmRead(client: Client, m: Message, key: number, flag = false) {
  client.readAcks ??= {}
  client.readAcks[m.id] = { rev: m.rev, key, flag }
}

export function add(state: State, d: Draft, folder = '2', read = false, date = new Date().toISOString()) {
  if (!state.mailbox && state.messages.length >= 24) remove(state, state.messages.at(-1)!)
  const rev = ++state.rev
  const m = {
    subject: d.subject,
    body: d.body,
    file: d.file,
    id: folder + ':' + rev,
    folder,
    rev,
    created: rev,
    read,
    date,
  }
  state.messages.unshift(m)
  return m
}
export function remove(state: State, m: Message) {
  state.messages.splice(state.messages.indexOf(m), 1)
  state.deleted.push({ id: m.id, folder: m.folder, rev: ++state.rev })
  if (state.deleted.length > (state.history ? 580 : 80)) state.floor = state.deleted.shift()!.rev
}
function move(state: State, m: Message, f: string) {
  remove(state, m)
  return add(state, m, f, m.read, m.date)
}
export function latest(state: State, f: string) {
  return Math.max(1, ...[...state.messages, ...state.deleted].filter((m) => m.folder === f).map((m) => m.rev))
}
export function info(m: Message) {
  const bytes = fileSizes[m.file]
  if (!bytes) return
  return {
    bytes,
    // Match Exchange's MS-ASEMAIL 4.1.3.2 example, including escaping.
    ref: (m.id + ':0').replaceAll(':', '%3a'),
    name: 'Relay-' + m.created + (m.file === 'txt' ? '.txt' : m.file === 'pdf' ? '.pdf' : '.bin'),
    type: m.file === 'txt' ? 'text/plain' : m.file === 'pdf' ? 'application/pdf' : 'application/octet-stream',
  }
}
function fileData(m: Message, from: number, to: number) {
  if (m.file === 'pdf') return pdf.subarray(from, to + 1)
  const line = Buffer.from('Mail Relay  |  Synthetic attachment ' + m.id + '  |  ' + m.date + '\r\n')
  return Buffer.alloc(
    to - from + 1,
    Buffer.concat([line.subarray(from % line.length), line.subarray(0, from % line.length)]),
  )
}
function source(m: Message, from: number, to: number): Source {
  return {
    length: to - from + 1,
    *chunks() {
      const chunk = 57 * 1536
      for (let start = from; start <= to; start += chunk)
        yield fileData(m, start, Math.min(to, start + chunk - 1))
    },
  }
}
export function prefs(opt: Tag | undefined): Pref {
  const list = all(opt, 'BodyPreference')
  // Synthetic messages are unsigned. MIMESupport 1 applies only to S/MIME.
  const mime = get(opt, 'MIMESupport') === '2' && list.find((p) => get(p, 'Type') === '4')
  const pref = mime || list.find((p) => ['1', '2'].includes(get(p, 'Type')))
  return {
    type: mime ? 4 : get(pref, 'Type') === '2' ? 2 : 1,
    limit: Math.max(0, Math.trunc(Number(get(pref, 'TruncationSize', mime ? '40000000' : '65536'))) || 0),
    allOrNone: get(pref, 'AllOrNone') === '1',
  }
}
const to = '"Relay Demo" <' + address + '>',
  from = '"Mail Relay" <test@example.invalid>'
export function bodyData(m: Message, options: Pref, budget: { left: number }) {
  if (options.type === 4) {
    const file = info(m)
    const mime = mimeMessage(m, to, from, file ? { ...file, data: source(m, 0, file.bytes - 1) } : undefined)
    const limit = Math.min(budget.left, options.limit)
    const cut = mime.length > limit
    const n = cut && options.allOrNone ? 0 : Math.min(limit, mime.length)
    budget.left -= n
    return B(
      'Body',
      B('Type', 4),
      B('EstimatedDataSize', mime.length),
      B('Truncated', cut ? 1 : 0),
      n > 0 ? { ...B('Data'), source: prefix(mime, n) } : undefined,
    )
  }
  const html = m.body
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/\r?\n/g, '<br>')
  const bytes = Buffer.from(
    options.type === 2 ? '<html><body>' + html + '</body></html>' : m.body.replace(/\r?\n/g, '\r\n'),
  )
  const cut = bytes.length > options.limit
  const body =
    cut && options.allOrNone
      ? ''
      : bytes
          .subarray(0, options.limit)
          .toString('utf8')
          .replace(/\uFFFD$/, '')
  return B(
    'Body',
    B('Type', options.type),
    B('EstimatedDataSize', bytes.length),
    B('Truncated', cut ? 1 : 0),
    body ? B('Data', body) : undefined,
  )
}
export function content(m: Message, options: Pref, budget: { left: number }) {
  const file = info(m)
  return [
    E('To', to),
    E('From', from),
    E('Subject', m.subject),
    E('DateReceived', m.date),
    E('DisplayTo', 'Relay Demo'),
    E('ThreadTopic', m.subject),
    E('Importance', 1),
    E('Read', m.read ? 1 : 0),
    file
      ? B(
          'Attachments',
          B(
            'Attachment',
            B('DisplayName', file.name),
            B('FileReference', file.ref),
            B('Method', 1),
            B('EstimatedDataSize', file.bytes),
          ),
        )
      : undefined,
    bodyData(m, options, budget),
    E('MessageClass', 'IPM.Note'),
    E('InternetCPID', 65001),
    E('Flag'),
    E('ContentClass', 'urn:content-classes:message'),
    B('NativeBodyType', 1),
  ]
}
export function basic(cmd: string, n: Tag, state: State): Tag {
  switch (cmd) {
    case 'FolderSync': {
      const initial = get(n, 'SyncKey') === '0'
      if (!initial && get(n, 'SyncKey') !== '1') return F('FolderSync', F('Status', 9))
      const changes = initial
        ? Object.entries(state.mailbox ? { '2': 'Inbox' } : folders).map(([f, name]) =>
            F('Add', F('ServerId', f), F('ParentId', 0), F('DisplayName', name), F('Type', f)),
          )
        : []
      return F(
        'FolderSync',
        F('Status', 1),
        F('SyncKey', 1),
        F('Changes', F('Count', changes.length), ...changes),
      )
    }
    case 'Provision': {
      const p = sub(sub(n, 'Policies'), 'Policy')
      // Policy status 2 means there is no policy for this client.
      return V(
        'Provision',
        V('Status', 1),
        sub(n, 'DeviceInformation') ? S('DeviceInformation', S('Status', 1)) : undefined,
        p
          ? V('Policies', V('Policy', V('PolicyType', 'MS-EAS-Provisioning-WBXML'), V('Status', 2)))
          : undefined,
      )
    }
    case 'Settings':
      return S(
        'Settings',
        S('Status', 1),
        ...n.children.map((c) => {
          if (c.name === 'DeviceInformation') return S('DeviceInformation', S('Status', 1))
          if (c.name === 'UserInformation')
            return S(
              'UserInformation',
              S('Status', 1),
              S(
                'Get',
                S(
                  'Accounts',
                  S(
                    'Account',
                    S('AccountId', '1'),
                    S('AccountName', 'Mail Relay'),
                    S('UserDisplayName', state.mailbox || 'Relay Demo'),
                    S('SendDisabled', 1),
                    S('EmailAddresses', S('PrimarySmtpAddress', state.mailbox || address)),
                  ),
                ),
              ),
            )
          return S('Status', 2)
        }),
      )
    case 'GetItemEstimate':
      return G(
        cmd,
        ...all(sub(n, 'Collections'), 'Collection').map((c) => {
          const f = get(c, 'CollectionId'),
            key = Number(get(c, 'SyncKey', '0'))
          return G(
            'Response',
            G('Status', known(f) ? 1 : 2),
            G(
              'Collection',
              G('CollectionId', f),
              G('Estimate', state.messages.filter((m) => m.folder === f && m.rev > key).length),
            ),
          )
        }),
      )
    case 'MoveItems':
      return M(
        cmd,
        ...all(n, 'Move').map((op) => {
          const id = get(op, 'SrcMsgId'),
            dst = get(op, 'DstFldId'),
            m = state.messages.find((m) => m.folder === get(op, 'SrcFldId') && m.id === id)
          const status = state.mailbox ? 2 : !m ? 1 : !known(dst) ? 2 : m.folder === dst ? 4 : 3
          return M(
            'Response',
            M('SrcMsgId', id),
            M('Status', status),
            status === 3 ? M('DstMsgId', move(state, m!, dst).id) : undefined,
          )
        }),
      )
    default:
      throw Error('Unknown command')
  }
}

export function flagTag(starred?: boolean) {
  return starred ? E('Flag', E('Status', 2), E('FlagType', 'Follow up')) : E('Flag')
}
export function sync(
  n: Tag | undefined,
  state: State,
  client: Client,
  render?: (m: Message, p: Pref, isAdd: boolean) => Tag,
  // Numeric per-command status, or the ServerId of a confirmed draft Add.
  readResults?: ReadonlyMap<Tag, number | string>,
  extra?: { folders: string[]; respond: (col: Tag) => Tag },
  findHit?: (folder: string, id: string) => Message | undefined,
) {
  if (state.mailbox && !render) throw Error('Missing Gmail renderer')
  const budget = { left: 40_000_000 }
  const requests = n
    ? all(sub(n, 'Collections'), 'Collection')
    : (client.lastSync ?? []).map((f) =>
        A('Collection', A('CollectionId', f), A('SyncKey', client.keys[f] || 0)),
      )
  if (!requests.length || requests.length > 12) return A('Sync', A('Status', 13))
  if (extra?.folders.some((id) => requests.filter((c) => get(c, 'CollectionId') === id).length > 1))
    return A('Sync', A('Status', 13))
  client.lastSync = requests
    .map((c) => get(c, 'CollectionId'))
    .filter((f) => (state.view ? f === state.view : known(f) || extra?.folders.includes(f)))
  const collections = requests.map((c) => {
    const f = get(c, 'CollectionId'),
      key = Number(get(c, 'SyncKey', '-1'))
    const response = (status: number, k: number, ...rest: (Tag | undefined)[]) =>
      A('Collection', A('SyncKey', k), A('CollectionId', f), A('Status', status), ...rest)
    if (extra && !state.mailbox && extra.folders.includes(f)) return extra.respond(c)
    if (state.mailbox ? f !== (state.view ?? '2') : !known(f)) return response(12, 0)
    const opt = sub(c, 'Options')
    if (opt || !client.prefs[f]) client.prefs[f] = prefs(opt)
    if (key === 0) {
      if (state.mailbox) {
        delete client.delivered
        delete client.readAcks
      }
      delete client.draftAdds
      client.keys[f] = 1
      return response(1, 1)
    }
    const page = state.mailbox ? client.delivered : undefined
    const tracked =
      key === 1 ? [] : page?.key === key ? page.ids : page?.previous === key ? page.before : undefined
    // A page of very old surviving messages can precede the tombstone
    // floor. Only continue if every previously sent ID is accounted for.
    const knownIds =
      tracked && key < state.floor
        ? new Set([...state.messages, ...state.deleted].map((m) => m.id))
        : undefined
    const complete = knownIds && tracked?.every((id) => knownIds.has(id))
    if (
      !Number.isSafeInteger(key) ||
      key < 1 ||
      key > state.rev ||
      (key !== 1 && key < state.floor && !complete)
    )
      return response(3, 0)
    const acks = client.readAcks
    if (acks) {
      // Keep a lost upload reply replayable until Mail uses the new key.
      const current = new Map(state.messages.map((m) => [m.id, m.rev]))
      for (const [id, ack] of Object.entries(acks))
        if (ack.rev <= key || current.get(id) !== ack.rev) delete acks[id]
      if (!Object.keys(acks).length) delete client.readAcks
    }
    const replies: Tag[] = []
    const createdDrafts = new Set(client.draftAdds)
    for (const op of sub(c, 'Commands')?.children ?? []) {
      const id = get(op, 'ServerId'),
        m =
          state.messages.find((m) => m.folder === f && m.id === id) ??
          (op.name === 'Fetch' ? findHit?.(f, id) : undefined)
      if (state.view && op.name === 'Delete' && readResults?.get(op) === 1) continue
      if (op.name === 'Add') {
        const result = readResults?.get(op)
        const clientId = A('ClientId', get(op, 'ClientId'))
        if (typeof result === 'string' && result) {
          createdDrafts.add(result)
          replies.push(A('Add', clientId, A('ServerId', result), A('Status', 1)))
        } else {
          const status = typeof result === 'number' && result !== 1 ? result : 6
          replies.push(A('Add', clientId, A('Status', status)))
        }
        continue
      }
      if (!['Change', 'Delete', 'Fetch'].includes(op.name)) continue
      if (!m) {
        replies.push(A(op.name, A('ServerId', id), A('Status', 8)))
        continue
      }
      if (state.mailbox && op.name !== 'Fetch') {
        // ActiveSync acknowledges a successful client Change by omission.
        const ack = acks?.[id]
        const app = sub(op, 'ApplicationData')
        const read = sub(app, 'Read')
        const retry =
          op.name === 'Change' &&
          ack?.key === key &&
          op.page === 0 &&
          op.children.length === 2 &&
          app?.page === 0 &&
          app.children.length === 1 &&
          read?.page === 2 &&
          !read.children.length &&
          read.value === (m.read ? '1' : '0')
        const status = readResults?.get(op) ?? (retry ? 1 : 6)
        if (status !== 1) replies.push(A(op.name, A('ServerId', id), A('Status', status)))
        continue
      }
      if (op.name === 'Delete') {
        if (f !== '4' && sub(c, 'DeletesAsMoves') && get(c, 'DeletesAsMoves') !== '0') move(state, m, '4')
        else remove(state, m)
      } else if (op.name === 'Change') {
        const read = get(sub(op, 'ApplicationData'), 'Read')
        if (read && m.read !== (read === '1')) {
          m.read = read === '1'
          m.rev = ++state.rev
        }
      } else
        replies.push(
          A(
            'Fetch',
            A('ServerId', id),
            A('Status', 1),
            render
              ? render(m, client.prefs[f], false)
              : A('ApplicationData', ...content(m, client.prefs[f], budget)),
          ),
        )
    }
    const window = Math.max(1, Math.floor(Number(get(c, 'WindowSize', '24')) || 24))
    const limit = Math.min(state.mailbox ? 2 : 24, window)
    const delivered = state.mailbox
      ? new Set(tracked ?? state.messages.filter((m) => m.created <= key).map((m) => m.id))
      : undefined
    // A label can lose a moved item before its very first page. Mail
    // already has that ID from MoveItems even when the sync key is 1.
    const label = state.view?.startsWith('l')
    const moves = label ? new Set(client.labelMoves) : undefined
    const removals =
      key === 1 ? state.deleted.filter((d) => moves?.has(d.id) || createdDrafts.has(d.id)) : state.deleted
    const changes = ([...state.messages, ...removals] as (Message | State['deleted'][number])[])
      .filter(
        (m) => m.folder === f && m.rev > key && (!state.history || 'created' in m || delivered?.has(m.id)),
      )
      .sort((a, b) => a.rev - b.rev)
    // Send up to 25 lightweight age removals or flag corrections while
    // retaining the same two-body budget for Gmail.
    const batch: typeof changes = []
    let bodies = 0
    const download = get(c, 'GetChanges') !== '0'
    let through = key
    let more = false
    for (const change of changes) {
      const ack = acks?.[change.id]
      // A confirmed read is already on this phone. Even an upload-only
      // Sync may pass it, but never jump over a pending Add or removal.
      if (ack && !ack.flag && delivered?.has(change.id)) {
        through = change.rev
        continue
      }
      if (!download && (!('created' in change) || !createdDrafts.has(change.id))) break
      if (
        batch.length >= (state.history ? Math.min(25, window) : limit) ||
        (state.history && 'created' in change && !delivered?.has(change.id) && ++bodies > limit)
      ) {
        more = true
        break
      }
      batch.push(change)
      through = change.rev
    }
    const before = delivered ? [...delivered] : []
    const out = batch.flatMap((m) => {
      if (!('created' in m)) {
        delivered?.delete(m.id)
        return A(state.history || label ? 'SoftDelete' : 'Delete', A('ServerId', m.id))
      }
      const isAdd = delivered ? !delivered.has(m.id) : m.created > key
      delivered?.add(m.id)
      // The Add response already delivered this draft. Fetching it again
      // before Gmail indexes the write could lose the acknowledgement.
      if (createdDrafts.has(m.id)) return []
      // In-place Gmail changes are read status and, in a trial, stars.
      // Do not download full MIME again just to correct a flag.
      const app = render
        ? isAdd
          ? render(m, client.prefs[f], true)
          : A(
              'ApplicationData',
              acks?.[m.id] ? undefined : E('Read', m.read ? 1 : 0),
              state.view ? flagTag(m.starred) : undefined,
            )
        : A('ApplicationData', ...content(m, client.prefs[f], budget))
      return A(isAdd ? 'Add' : 'Change', A('ServerId', m.id), app)
    })
    // The initial snapshot skips tombstones. Once the snapshot is complete,
    // advance past any deletes newer than the newest surviving message too.
    const next =
      (key === 1 || state.history) && !more && download
        ? Math.max(key, latest(state, f), state.floor)
        : through
    if (delivered && (next !== key || !page))
      client.delivered = { key: next, ids: [...delivered], previous: key, before }
    if (createdDrafts.size) {
      // Retain until the incoming key covers the item, including replay.
      const pending = changes.filter((m) => createdDrafts.has(m.id)).map((m) => m.id)
      if (pending.length) client.draftAdds = pending
      else delete client.draftAdds
    }
    // Prune on acknowledgement, never on transmission. A lost response
    // must still be replayable from the same key.
    if (moves?.size && key > 1) {
      for (const m of [...state.messages, ...state.deleted]) if (m.rev <= key) moves.delete(m.id)
      client.labelMoves = [...moves]
    }
    client.keys[f] = next
    return response(
      1,
      next,
      replies.length ? A('Responses', ...replies) : undefined,
      download && more ? A('MoreAvailable') : undefined,
      out.length ? A('Commands', ...out) : undefined,
    )
  })
  return A('Sync', A('Collections', ...collections))
}
// Report the planned response bytes. Do not consume the stream or persist
// any body content. A MIME response can be a short preview of a large file.
export function bodySummary(parent: Tag) {
  const body = sub(parent, 'Body')
  const type = get(body, 'Type')
  const file = get(sub(sub(parent, 'Attachments'), 'Attachment'), 'DisplayName')
  const label = file ? file + ' · ' : ''
  if (type !== '4') return label + (type === '2' ? 'HTML' : 'text')
  const total = Number(get(body, 'EstimatedDataSize'))
  const length = sub(body, 'Data')?.source?.length ?? 0
  const size = total.toLocaleString('en-US') + ' bytes'
  const partial = get(body, 'Truncated') === '1'
  return (
    label +
    (partial ? 'Partial MIME · ' + length.toLocaleString('en-US') + ' of ' + size : 'Full MIME · ' + size)
  )
}

export function fetchItems(n: Tag, state: State, multi: boolean) {
  const bins: Source[] = []
  const budget = { left: 40_000_000 }
  const notes: string[] = []
  let used = 0
  const requests = all(n, 'Fetch')
  if (requests.length > 12) throw Error('Too many fetches')
  const result = requests.map((op) => {
    const ref = get(op, 'FileReference'),
      options = sub(op, 'Options')
    if (!ref) {
      const f = get(op, 'CollectionId'),
        id = get(op, 'ServerId'),
        m = state.messages.find((m) => m.id === id && m.folder === f)
      const props = m ? I('Properties', ...content(m, prefs(options), budget)) : undefined
      notes.push(props ? bodySummary(props) : 'Message not found')
      return I(
        'Fetch',
        I('Status', m ? 1 : 6),
        A('CollectionId', f),
        A('ServerId', id),
        m ? A('Class', 'Email') : undefined,
        props,
      )
    }
    // The identifier is opaque. Also honor old colon IDs and peers that
    // decode or capitalize percent escapes while round-tripping them.
    const canonical = ref.replace(/%3a/gi, ':').replaceAll(':', '%3a')
    const m = state.messages.find((m) => info(m)?.ref === canonical),
      file = m && info(m)
    const respond = (status: number, data?: Tag) =>
      I('Fetch', I('Status', status), B('FileReference', ref), data)
    if (!m || !file) {
      notes.push('File not found')
      return respond(6)
    }
    const range = get(options, 'Range')
    const [start, end] = range ? range.split('-').map(Number) : [0, file.bytes - 1]
    if (range && (!/^\d+-\d+$/.test(range) || start > end || start >= file.bytes)) return respond(8)
    const stop = Math.min(end, file.bytes - 1)
    const src = source(m, start, stop)
    if (used + src.length > 25 * 1024 * 1024) return respond(11)
    used += src.length
    notes.push(file.name + (range ? ' · range ' + start + '–' + stop : ''))
    const data = multi ? I('Part', bins.push(src)) : { ...I('Data'), source: base64(src) }
    return respond(
      1,
      I(
        'Properties',
        B('ContentType', file.type),
        range ? I('Range', start + '-' + stop) : undefined,
        range ? I('Total', file.bytes) : undefined,
        data,
      ),
    )
  })
  const resultTag = I('ItemOperations', I('Status', 1), I('Response', ...result))
  const type = multi ? multipart : wbxml
  return { data: wire(resultTag, multi ? bins : undefined), type, used, note: notes.slice(0, 2).join(', ') }
}
