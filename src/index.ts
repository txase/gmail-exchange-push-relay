import { deliveryEvent, deliveryReport, deliveryKey } from './delivery.ts'
import {
  affectsWindow,
  filterOf,
  observe,
  inboxKey,
  plan,
  due,
  progress,
  refreshHistory,
  type Candidate,
  type Signal,
} from './history.ts'
import { interruptPaging } from './paging.ts'
import { markComparison, compareSync, compareEvent } from './compare.ts'
import {
  beginScroll,
  beginPaging,
  noteScrollSearch,
  scrollReport,
  scrollEstimate,
  scrollFolders,
  scrollItems,
  scrollPage,
  type ScrollRun,
} from './scroll.ts'
import {
  comparisonKey,
  type DraftStatus,
  draftStatusKey,
  optionsSeen,
  protocolVersion,
} from './draft-status.ts'
import { Pilot, isCompose, invalidate, resetViews, pendingView, knownReads } from './pilot.ts'
import { FindCache, type FindUsage } from './find-cache.ts'
import { findTimings, FindTiming, receivedHeader } from './find-timing.ts'
import { FindFailure } from './find.ts'
import { searchReport, SearchPause } from './search-budget.ts'
import {
  affected,
  folderKey,
  draftFolder,
  inboxFolder,
  labelNames,
  type Tree,
  type Settings,
  type View,
} from './folders.ts'
import { DurableObject } from 'cloudflare:workers'
import { Buffer } from 'node:buffer'
import { Access, originFor, securityHeaders } from './access.ts'
import { hash, match, parseDevice } from './credentials.ts'
export { Access }
import { site } from './site.ts'
import {
  notification,
  seal,
  unseal,
  exchange,
  watch,
  GmailHttpError,
  type Grant,
  type Token,
} from './google.ts'
import {
  applyReadChanges,
  unreadInbox,
  snapshot,
  reconcile,
  gmailSync,
  gmailItems,
  StaleMessage,
} from './inbox.ts'
import page from './index.html'
import setupScript from '../scripts/google-cloud.sh'
import { acceptedCommands, commands, query, wire, decode, get, sub, all, wbxml, type Tag } from './codec.ts'
import {
  P,
  A,
  add,
  basic,
  bodySummary,
  fetchItems,
  fileSizes,
  info,
  known,
  latest,
  newClient,
  newState,
  sync,
  type Draft,
  type State,
  type Client,
} from './mail.ts'

export interface Env {
  MAIL: DurableObjectNamespace<Mailbox>
  ACCESS: DurableObjectNamespace<Access>
  AUTH_LIMIT: RateLimit
  DEVICE_KEY: string
  APPROVE_HASH: string
  FIRST_OWNER?: string
  VAULT_KEY: string
}
type Connection = { id: string; encrypted: string; writeAfter?: number }
type UnreadBackup = { capturedAt: string; messageIds: string[] }
type Health = {
  resend?: number
  sequence?: number
  includeOlder?: boolean
  unreadTotal?: number
  moreUnread?: boolean
  last: number
  expires: number
  renew: number
  failed?: boolean
  notified?: number
}
type Entry = { time: number; action: string; note: string; device: string; find?: FindUsage }
type Scheduled = { due: number; draft: Draft }
type Listener = { device: string; boot: string; start: number; folders: string[]; seconds: number }
const base = {
  ...securityHeaders,
  'MS-Server-ActiveSync': '14.3',
  'X-Content-Type-Options': 'nosniff',
}
const capabilities = {
  ...base,
  'MS-ASProtocolVersions': '14.1',
  'MS-ASProtocolCommands': commands.filter((cmd) => !isCompose(cmd) && cmd !== 'Search').join(','),
  Allow: 'OPTIONS, POST',
  Public: 'OPTIONS, POST',
}
function trialHeaders(drafts: boolean, send: boolean) {
  return {
    'MS-ASProtocolVersions': drafts ? '14.1,16.0' : '14.1',
    'MS-ASProtocolCommands': commands.filter((cmd) => !isCompose(cmd) || send).join(','),
  }
}
const json = (data: unknown, status = 200) => Response.json(data, { headers: base, status })
function reply(n: Tag, extra: Record<string, string> = {}) {
  return new Response(wire(n), { headers: { ...base, 'Content-Type': wbxml, ...extra } })
}
function ping(status: number, fs: string[] = [], seconds?: number, extra?: Record<string, string>) {
  return reply(
    P(
      'Ping',
      P('Status', status),
      status === 6 ? P('MaxFolders', 32) : undefined,
      fs.length ? P('Folders', ...fs.map((f) => P('Folder', f))) : undefined,
      seconds ? P('HeartbeatInterval', seconds) : undefined,
    ),
    extra,
  )
}
// Distinguish a multi-folder Ping from separate alerts. Never put user
// label names or IDs in the activity history.
function pingFolders(fs: string[]) {
  const names: string[] = []
  if (fs.includes('2') || fs.includes('p2')) names.push('Inbox')
  if (fs.includes('p5')) names.push('Sent')
  const others = fs.length - names.length
  if (others) names.push(others + ' other' + (others === 1 ? '' : 's'))
  return names.join(', ')
}
function validDraft(d: Draft) {
  return (
    d &&
    typeof d.subject === 'string' &&
    d.subject.trim() &&
    d.subject.length <= 100 &&
    typeof d.body === 'string' &&
    d.body.length <= 1200 &&
    !/[\0-\x1f\x7f]/.test(d.subject) &&
    !/[\0-\x08\x0b\x0c\x0e-\x1f]/.test(d.body) &&
    typeof d.file === 'string' &&
    Object.hasOwn(fileSizes, d.file)
  )
}
export class Mailbox extends DurableObject<Env> {
  private candidates = new Map<string, Candidate>()
  private boot = crypto.randomUUID()
  private get kv() {
    return this.ctx.storage.kv
  }
  private state() {
    let s = this.kv.get<State>('mail')
    if (!s) {
      s = newState()
      add(s, {
        subject: 'Welcome to Mail Relay',
        body: 'Your Exchange inbox is connected. Open the test console to send yourself a new message while your iPhone is locked. This mailbox is synthetic and cannot send external mail.',
        file: 'txt',
      })
      this.kv.put('mail', s)
    }
    return s
  }
  private log(action: string, note: string, device = '', find?: FindUsage) {
    const list = this.kv.get<Entry[]>('events') ?? []
    list.unshift({ time: Date.now(), action, note, device: device.slice(0, 6), ...(find && { find }) })
    this.kv.put('events', list.slice(0, 50))
  }
  private opened(device?: string) {
    return this.ctx.getWebSockets(device).filter((ws) => ws.readyState === WebSocket.OPEN)
  }
  private client(id: string) {
    return this.kv.get<Client>('d:' + id) ?? newClient()
  }
  private experiment(id?: string) {
    const run = this.kv.get<ScrollRun>('scroll')
    return !id || run?.device === id ? run : undefined
  }
  private trial(id?: string) {
    const mode = this.kv.get<Settings>('pilot')
    return !id || mode?.device === id ? mode : undefined
  }
  private hierarchyChanged(id: string) {
    for (const ws of this.opened(id)) {
      try {
        ws.send(JSON.stringify({ hierarchy: true }))
        ws.close(1000, 'reload folders')
      } catch {}
    }
  }
  private pending(s: State, c: Client, fs: string[], id: string) {
    // Restrict only the Ping reply. Keep Mail's subscription and every
    // pending folder revision intact for direct Sync and later opt-in.
    const mode = this.trial(id)
    if (mode)
      return fs.filter((f) => (!mode.inboxPushOnly || f === inboxFolder(mode)) && pendingView(this.kv, f))
    const local = s.mailbox ? this.kv.get<State>(inboxKey(id)) : undefined
    if (local?.history)
      return fs.filter(
        (f) =>
          f === '2' &&
          (this.kv.get('reload:' + id) ||
            local.history!.generation !== (this.health().sequence ?? 0) ||
            latest(local, f) > (c.keys[f] ?? 1)),
      )
    return fs.filter(
      (f) => (f === '2' && s.mailbox && this.kv.get('reload:' + id)) || latest(s, f) > (c.keys[f] ?? 1),
    )
  }
  private inboxPing(id: string, fs: string[], note: string) {
    const trial = this.trial(id)
    if (trial && fs.includes(inboxFolder(trial))) deliveryEvent(this.kv, 'Ping', note)
  }
  private wake(s: State, except?: string, only?: string) {
    let sent = 0
    for (const ws of this.opened(only)) {
      const meta = ws.deserializeAttachment() as Listener
      if (meta.device === except) continue
      const fs = this.pending(s, this.client(meta.device), meta.folders, meta.device)
      if (!fs.length) continue
      const resumed = meta.boot !== this.boot
      try {
        ws.send(JSON.stringify({ fs, resumed }))
        ws.close(1000, 'new mail')
        this.log(
          'Ping',
          'Changes reported after ' +
            Math.round((Date.now() - meta.start) / 1000) +
            's' +
            (resumed ? ' · new object instance' : '') +
            (s.mailbox ? ' · signaled ' + pingFolders(fs) : ''),
          meta.device,
        )
        this.inboxPing(meta.device, fs, 'Inbox change signaled')
        sent++
      } catch {
        this.log('Ping', 'Socket disconnected', meta.device)
      }
    }
    return sent
  }
  private register(url: URL, s: State, id: string) {
    const c = this.client(id)
    if (c.scrollRefresh && !s.mailbox) return ping(7)
    const h = url.searchParams.get('seconds')
    const seconds = h === null ? c.heartbeat : Number(h)
    const fs = url.searchParams.has('folders')
      ? url.searchParams.get('folders')!.split(',').filter(Boolean)
      : c.folders
    if (seconds === undefined || !fs?.length) return ping(3)
    if (!Number.isSafeInteger(seconds)) return ping(4)
    if (seconds < 60 || seconds > 1800) return ping(5, [], seconds < 60 ? 60 : 1800)
    const mode = this.trial(id)
    const allowed = mode ? (this.kv.get<string[]>('folderIds') ?? []) : undefined
    if (fs.length > 32) return ping(6)
    const run = s.mailbox ? undefined : this.experiment(id)
    const scrollFolder = run?.folder
    if (run && (compareEvent(run, 'Ping') || interruptPaging(run))) this.kv.put('scroll', run)
    if (
      (mode && !allowed?.includes(inboxFolder(mode))) ||
      fs.some((f) =>
        allowed ? !allowed.includes(f) : !known(f) && f !== scrollFolder && f !== run?.paging?.folder,
      )
    ) {
      if (mode) {
        this.kv.delete('lastFolders')
        this.log(
          'Ping',
          fs.includes('2') && !mode.stableInbox
            ? 'Original Inbox requested · refresh folder list'
            : 'Folder list refresh requested',
          id,
        )
      }
      return ping(7)
    }
    c.folders = fs
    c.heartbeat = seconds
    this.kv.put('d:' + id, c)
    for (const prior of this.opened(id)) {
      prior.send('{"fs":[]}')
      prior.close(1000, 'replaced')
    }
    const dirty = this.pending(s, c, fs, id)
    if (dirty.length) {
      this.log(
        'Ping',
        'Changes waiting · immediate reply' + (s.mailbox ? ' · signaled ' + pingFolders(dirty) : ''),
        id,
      )
      this.inboxPing(id, dirty, 'Inbox change signaled on reconnect')
      return ping(2, dirty)
    }
    if (this.opened().length >= 12) return json({ error: 'Too many listeners' }, 429)
    const pair = new WebSocketPair()
    this.ctx.acceptWebSocket(pair[1], [id])
    pair[1].serializeAttachment({ device: id, boot: this.boot, start: Date.now(), folders: fs, seconds })
    this.log(
      'Ping',
      'Listening for ' + seconds + 's' + (s.mailbox ? ' · watching ' + pingFolders(fs) : ''),
      id,
    )
    return new Response(null, { status: 101, webSocket: pair[0], headers: { 'X-Seconds': String(seconds) } })
  }
  private deliver(d: Draft, s: State) {
    const msg = add(s, d)
    this.kv.put('mail', s)
    this.log('Delivery', 'Message added to Inbox' + (info(msg) ? ' · attachment included' : ''))
    return this.wake(s)
  }
  private previews?: FindCache
  private resetViews() {
    this.previews = undefined
    resetViews(this.kv)
  }
  private queue: Promise<void> = Promise.resolve()
  private updating = false
  private accessToken?: { value: string; until: number; blob: string }
  private current() {
    return this.kv.get<Connection>('connection')
  }
  private health() {
    return this.kv.get<Health>('health') ?? { last: 0, expires: 0, renew: 0 }
  }
  // The owner sees counts and protocol outcomes only. Never return message
  // data, account IDs, device IDs, query parameters or Google responses.
  private report() {
    const s = this.kv.get<State>('mail')
    const active = this.opened()
      .map((ws) => ws.deserializeAttachment() as Listener)
      .filter(
        (m) =>
          (m.folders.includes('2') || m.folders.includes('p2')) && m.start + m.seconds * 1000 > Date.now(),
      )
    const trial = this.trial()
    const inbox = trial ? this.kv.get<View>(folderKey(inboxFolder(trial))) : undefined
    const events = (this.kv.get<Entry[]>('events') ?? []).map(({ time, action, note, find }) => ({
      ...(find && { find }),
      time,
      action,
      note,
    }))
    return json({
      ...this.health(),
      delivery: trial ? deliveryReport(this.kv) : undefined,
      search: trial ? searchReport(this.kv) : undefined,
      timings: trial ? findTimings(this.kv) : undefined,
      paging: trial ? progress(inbox?.state) : this.kv.get('pagingSummary'),
      backup: this.kv.get('unreadReceipt'),
      pilot: trial
        ? {
            user: trial.user,
            inboxPushOnly: trial.inboxPushOnly === true,
            organize: trial.organize,
            send: trial.send,
            selfConfirmed: this.kv.get('selfConfirmed') === true,
            ...(trial.send !== 'off' && { sendStatus: this.kv.get('sendStatus') }),
            drafts: trial.drafts,
            ...(trial.drafts && { draftStatus: this.kv.get<DraftStatus>(draftStatusKey) ?? {} }),
            limit: trial.limit,
            folders: this.kv.get<string[]>('folderIds')?.length ?? 0,
            ready: !!inbox?.client.delivered,
            legacyInbox: !trial.stableInbox,
            count: inbox?.state.messages.length,
          }
        : undefined,
      twoWay: this.current()?.writeAfter !== undefined,
      count: s?.messages.length ?? 0,
      unread: s?.flagsTracked ? s.messages.filter((m) => !m.read).length : undefined,
      listening: active.length,
      heartbeat: active[0]?.seconds,
      lastSync: this.kv.get('lastSync'),
      lastFetch: this.kv.get('lastFetch'),
      events,
    })
  }
  private cacheToken(connection: Connection, t: Token) {
    this.accessToken = {
      value: t.access_token,
      until: Date.now() + (t.expires_in - 90) * 1000,
      blob: connection.encrypted,
    }
  }
  private async token(connection: Connection) {
    if (this.current()?.encrypted !== connection.encrypted) throw Error('Disconnected')
    if (
      this.accessToken &&
      this.accessToken.blob === connection.encrypted &&
      this.accessToken.until > Date.now()
    )
      return this.accessToken.value
    const g = unseal<Grant>(this.env.VAULT_KEY, connection.id, connection.encrypted)
    const token = await exchange(g, g)
    if (this.current()?.encrypted !== connection.encrypted) throw Error('Disconnected')
    this.cacheToken(connection, token)
    return token.access_token
  }
  private async update(
    connection: Connection,
    history?: string,
    force = false,
    includeOlder?: boolean,
    confirmed?: Map<string, boolean>,
  ) {
    if (this.updating) return json({ error: 'Sync in progress. Try again.' }, 503)
    const previous = this.kv.get<string>('history')
    if (history && previous && BigInt(previous) >= BigInt(history)) return json({ ok: true })
    this.updating = true
    try {
      const same = () => this.current()?.encrypted === connection.encrypted
      const grant = unseal<Grant>(this.env.VAULT_KEY, connection.id, connection.encrypted)
      const token = await this.token(connection)
      const h = this.health()
      if (grant.push && (force || Date.now() >= h.renew)) {
        try {
          h.expires = await watch(token, grant.project, !!this.trial())
          h.renew = Math.min(Date.now() + 86400000, h.expires - 3600000)
        } catch {
          h.renew = Date.now() + 3600000
        }
      }
      h.includeOlder = includeOlder ?? h.includeOlder ?? false
      const trial = this.trial()
      const [listing, delta] = await Promise.all([
        snapshot(token, h.includeOlder),
        trial && history && previous ? affected(token, previous, inboxFolder(trial)) : undefined,
      ])
      h.unreadTotal = listing.unread.size
      h.moreUnread = listing.more
      if (!same()) return json({ error: 'Disconnected.' }, 409)
      const s = this.kv.get<State>('mail') ?? { ...newState(), mailbox: grant.email }
      if (s.mailbox !== grant.email) throw Error('Invalid mailbox')
      const rev = s.rev
      const migrated = !s.flagsTracked
      reconcile(s, listing, force)
      if (s.rev !== rev || migrated) this.kv.put('mail', s)
      if (history) {
        this.kv.put('history', history)
        h.notified = Date.now()
      }
      const dirty = !!history || force || s.rev !== rev || includeOlder !== undefined
      if (dirty) h.sequence = (h.sequence ?? 0) + 1
      if (force) h.resend = h.sequence
      h.last = Date.now()
      h.failed = false
      this.kv.put('health', h)
      if (history || force || s.rev !== rev)
        this.log(
          history ? 'Google push' : 'Gmail',
          listing.ids.length +
            ' in Inbox snapshot · ' +
            (s.rev === rev ? 'Inbox unchanged' : 'Inbox changed'),
        )
      const notifyTrial = dirty && this.trial()
      if (notifyTrial) {
        const inbox = inboxFolder(notifyTrial)
        const touched = delta?.folders
        if (s.rev !== rev) touched?.add(inbox)
        // The write path already invalidated the other copies. Do not
        // invalidate the origin a second time for that same snapshot.
        const reads = delta?.reads ?? confirmed
        const onlyReads =
          reads?.size &&
          !force &&
          includeOlder === undefined &&
          s.rev - rev ===
            s.messages.filter((m) => m.rev > rev && m.created <= rev && reads.get(m.remote!) === m.read)
              .length
        // Bound extra view lookups on Free. Large or mixed events
        // use the usual invalidation and still filter exact revisions.
        if (onlyReads && touched && touched.size <= 8) {
          for (const f of touched)
            if (knownReads(this.kv.get<View>(folderKey(f)), reads, !!h.includeOlder)) touched.delete(f)
        }
        if (!onlyReads || !confirmed) invalidate(this.kv, touched)
        const added = s.messages.filter((m) => m.created > rev)
        if (history || added.length) {
          const target = !touched || touched.has(inbox)
          deliveryEvent(
            this.kv,
            history ? 'Google push' : 'Gmail',
            added.length +
              ' new to Inbox snapshot · ' +
              added.filter((m) => !m.read).length +
              ' unread · ' +
              (target ? 'Inbox check requested' : 'No Inbox check requested'),
          )
        }
      }
      if (dirty) this.wake(s)
      await this.ctx.storage.setAlarm(Date.now() + (h.expires > Date.now() ? 1800000 : 900000))
      return json(h)
    } catch (e) {
      if (this.current()?.encrypted === connection.encrypted) {
        if (e instanceof GmailHttpError && e.status === 401) this.accessToken = undefined
        this.kv.put('health', { ...this.health(), failed: true })
        this.log('Gmail', 'Inbox check failed · retry scheduled')
        await this.ctx.storage.setAlarm(Date.now() + 900000)
      }
      return json({ error: 'Gmail unavailable. Check your connection and try again.' }, 503)
    } finally {
      this.updating = false
    }
  }
  private savedUnread(connection: Connection) {
    const blob = this.kv.get<string>('unreadBackup')
    if (!blob) return
    return unseal<UnreadBackup>(this.env.VAULT_KEY, 'inbox-unread:' + connection.id, blob)
  }
  private async captureUnread(connection: Connection) {
    try {
      if (!this.kv.get('unreadBackup')) {
        const messageIds = await unreadInbox(await this.token(connection))
        if (this.current()?.encrypted !== connection.encrypted) return json({}, 409)
        if (!this.kv.get('unreadBackup')) {
          const data: UnreadBackup = { capturedAt: new Date().toISOString(), messageIds }
          this.kv.put('unreadBackup', seal(this.env.VAULT_KEY, 'inbox-unread:' + connection.id, data))
        }
      }
      // Verify the stored file, including decryption, before issuing a receipt.
      const saved = this.savedUnread(connection)!
      const receipt = { capturedAt: saved.capturedAt, count: saved.messageIds.length }
      this.kv.put('unreadReceipt', receipt)
      return json(receipt)
    } catch {
      return json({ error: 'Could not save a complete unread list.' }, 503)
    }
  }
  private async control(path: string, req: Request) {
    const data = await req.json<{
      history?: string
      mode?: string
      token?: Token
      id?: string
      encrypted?: string
      device?: string
      user?: string
      organize?: boolean
      inboxPushOnly?: boolean
      drafts?: boolean
      send?: 'on' | 'off' | 'self'
      limit?: number
    }>()
    const current = this.current()
    if (path === '/_device-status' && current && data.device) {
      const id = data.device
      if (this.kv.get('revoked:' + id)) return json({}, 401)
      const mode = this.trial(id)
      const folder = mode ? inboxFolder(mode) : '2'
      const c = this.client(id)
      const listening = this.opened(id).some((ws) => {
        const listener = ws.deserializeAttachment() as Listener
        return listener.folders.includes(folder) && listener.start + listener.seconds * 1000 > Date.now()
      })
      const synced = mode ? this.kv.get<View>(folderKey(folder))?.client.delivered : c.delivered
      const h = this.health()
      return json({
        paired: true,
        synced: !!synced,
        listening,
        expires: h.expires,
        notified: h.notified,
        failed: !!h.failed,
        last: h.last,
      })
    }
    if (path === '/_scroll' && !current && data.device && data.user) {
      const id = data.device
      if (this.kv.get('revoked:' + id)) return json({}, 401)
      const run = this.experiment()
      const client = this.client(id)
      if (data.mode && ['top', 'bottom', 'finish'].includes(data.mode)) {
        if (!run || run.paging || run.device !== id || !markComparison(run, data.mode))
          return json({ error: 'Refresh the scroll test and check the current round.' }, 409)
        this.kv.put('scroll', run)
        return json({ ok: true, scroll: scrollReport(run) })
      }
      const forget = (f: string) => {
        delete client.keys[f]
        delete client.prefs[f]
        client.lastSync = client.lastSync?.filter((x) => x !== f)
        client.folders = client.folders?.filter((x) => x !== f)
      }
      if (data.mode === 'paging' && run?.device === id) {
        if (!beginPaging(run))
          return json({ error: 'Finish the comparison and refresh the scroll test first.' }, 409)
        this.kv.put('scroll', run)
      } else if (data.mode === 'unpage' && run?.device === id && run.paging) {
        forget(run.paging.folder)
        delete run.paging
        this.kv.put('scroll', run)
      } else if (data.mode === 'start') {
        if (run) return json({ error: 'A scroll test is running. Refresh to see it.' }, 409)
        this.kv.put('scroll', beginScroll(data.user, id))
      } else if (data.mode === 'stop' && run?.device === id) {
        this.kv.delete('scroll')
        forget(run.folder)
        if (run.paging) forget(run.paging.folder)
      } else return json({ error: 'Refresh the scroll test and try again.' }, 409)
      client.scrollRefresh = true
      this.kv.put('d:' + id, client)
      this.hierarchyChanged(id)
      return json({ ok: true })
    }
    if (path === '/_connect' && data.id && data.encrypted && data.token) {
      if (this.updating || this.kv.get('disconnected')) return json({ error: 'Retry connection.' }, 409)
      const connection = { id: data.id, encrypted: data.encrypted }
      const grant = unseal<Grant>(this.env.VAULT_KEY, connection.id, connection.encrypted)
      if (!grant.email || !connection.id.startsWith('gmail-') || (current && current.id !== connection.id))
        return json({}, 400)
      // Reconnect in place. Explicit consent must match an existing mailbox.
      const prior = this.kv.get<State>('mail')
      if (grant.modify && (!current || prior?.mailbox !== grant.email)) return json({}, 409)
      const oldHealth = this.health()
      this.previews = undefined
      this.kv.put('connection', connection)
      this.cacheToken(connection, data.token)
      const result = await this.update(connection, undefined, true)
      if (this.current()?.encrypted !== connection.encrypted) return json({}, 409)
      if (!result.ok) {
        this.accessToken = undefined
        if (current) {
          this.kv.put('connection', current)
          this.kv.put('health', oldHealth)
        } else await this.clearMailbox()
      } else {
        this.pauseTrial()
        if (grant.modify) {
          this.kv.put('connection', { ...connection, writeAfter: prior!.rev })
          this.log('Read status', 'Two-way sync enabled · waiting for a fresh Inbox sync')
        }
      }
      return result
    }
    if (path === '/_disconnect') {
      await this.clearMailbox()
      return json({ ok: true })
    }
    if (!current) return json({}, 404)
    if (path === '/_unsupported' && data.device) {
      if (this.trial(data.device) && !this.kv.get('revoked:' + data.device)) {
        const name = data.mode === 'ResolveRecipients' ? data.mode : 'Other command'
        this.log('Unsupported', name + ' · HTTP 501', data.device)
      }
      return json({})
    }
    if (path === '/_capabilities' && data.device) {
      const mode = this.trial(data.device)
      const allow = current.writeAfter !== undefined
      if (allow && mode?.drafts) {
        optionsSeen(this.kv)
        this.log('ActiveSync', 'OPTIONS · offered 14.1 and 16.0', data.device)
      }
      return json({
        trial: !!mode,
        send: !!mode && allow && mode.send !== 'off',
        drafts: !!mode && allow && mode.drafts,
      })
    }
    if (path === '/_pilot' && data.user && data.device) {
      const prior = this.trial()
      if (this.kv.get('revoked:' + data.device) || (prior && prior.device !== data.device))
        return json({ error: 'Stop the other phone trial first.' }, 409)
      if (data.mode === 'push') {
        if (!prior || prior.user !== data.user) return json({ error: 'Refresh the paired phone first.' }, 409)
        if (typeof data.inboxPushOnly !== 'boolean') return json({ error: 'Choose a push setting.' }, 400)
        // Do not change the trial version or interrupt in-flight mail operations.
        // An existing waiter reads this preference when it wakes.
        if (!!prior.inboxPushOnly !== data.inboxPushOnly) {
          this.kv.put('pilot', { ...prior, inboxPushOnly: data.inboxPushOnly })
          this.log('Push', data.inboxPushOnly ? 'Inbox only' : 'All watched folders', prior.device)
          if (!data.inboxPushOnly) this.wake(this.state(), undefined, prior.device)
        }
        return this.report()
      }
      if (data.mode === 'off') {
        this.kv.delete('pilot')
        this.resetViews()
        this.log('Trial', 'Inbox-only mode restored')
      } else {
        if (
          data.mode !== 'trial' ||
          ![12, 50, 100].includes(data.limit ?? 0) ||
          !['on', 'off', 'self'].includes(data.send ?? '') ||
          typeof data.organize !== 'boolean' ||
          typeof data.drafts !== 'boolean'
        )
          return json({ error: 'Invalid trial settings.' }, 400)
        const writes = data.organize || data.drafts || data.send !== 'off'
        if (
          writes &&
          (!prior ||
            current.writeAfter === undefined ||
            !this.kv.get<View>(folderKey(inboxFolder(prior)))?.client.delivered)
        )
          return json(
            { error: 'Sync the trial Inbox and enable two-way access before allowing changes.' },
            409,
          )
        if (data.send === 'on' && !this.kv.get('selfConfirmed'))
          return json({ error: 'Try sending to yourself first.' }, 409)
        const next: Settings = {
          stableInbox: prior ? !!prior.stableInbox : true,
          inboxPushOnly: prior?.inboxPushOnly === true,
          device: data.device,
          user: data.user,
          version: crypto.randomUUID(),
          organize: data.organize,
          send: data.send!,
          drafts: data.drafts,
          ...(data.drafts &&
            prior?.drafts &&
            prior.user === data.user && {
              draftVersion: prior.draftVersion ?? prior.version,
            }),
          limit: data.limit!,
        }
        if (!prior) {
          this.resetViews()
          this.kv.put('trialInboxReload', true)
        }
        if (prior?.drafts !== next.drafts || prior?.user !== next.user) {
          this.kv.delete(draftStatusKey)
          this.kv.delete(comparisonKey)
          const view = this.kv.get<View>(folderKey(draftFolder))
          if (view?.matches) {
            delete view.matches
            this.kv.put(folderKey(draftFolder), view)
          }
        }
        if (prior?.send !== next.send || prior?.user !== next.user) this.kv.delete('sendStatus')
        this.kv.put('pilot', next)
        invalidate(this.kv)
        this.log('Trial', writes ? 'Phone permissions updated' : 'Folder preview enabled')
      }
      this.hierarchyChanged(data.device)
      if (!prior || data.mode === 'off') {
        const h = this.health()
        h.renew = 0
        this.kv.put('health', h)
        if (!this.updating) await this.update(current)
      }
      return this.report()
    }
    if (path === '/_capture-unread') return this.captureUnread(current)
    if (path === '/_export-unread') {
      const backup = this.savedUnread(current)
      return backup
        ? json({ account: this.kv.get<State>('mail')?.mailbox, labels: ['INBOX', 'UNREAD'], ...backup })
        : json({ error: 'No unread backup.' }, 404)
    }
    if (path === '/_health') return this.report()
    if (path === '/_label-names') {
      const blob = this.trial() && this.kv.get<string>('tree')
      if (!blob) return json({})
      const tree = unseal<Tree>(this.env.VAULT_KEY, 'tree:' + current.id, blob)
      return json(labelNames(tree, current.id))
    }
    if (path === '/_disable-read-sync') {
      if (this.updating) return json({ error: 'Sync in progress. Try again.' }, 409)
      this.kv.put('connection', { id: current.id, encrypted: current.encrypted })
      this.pauseTrial()
      this.log('Read status', 'Updates to Gmail disabled')
      return this.report()
    }
    if (path === '/_reload' && data.device) {
      const mode = this.trial(data.device)
      if (mode) {
        // Invalidate in-flight work, then ask only this phone to rebind
        // its Inbox. Keep the old tree for the FolderSync delta.
        this.kv.put('pilot', { ...mode, stableInbox: true, version: crypto.randomUUID() })
        this.kv.delete(comparisonKey)
        this.kv.delete(folderKey(inboxFolder(mode)))
        this.kv.delete(deliveryKey)
        this.kv.delete('lastFolders')
        this.kv.delete('resumeAt')
        this.kv.put('trialInboxReload', true)
        this.candidates.delete(data.device)
        const client = this.client(data.device)
        if (client.folders?.includes('p2')) {
          client.folders = [...new Set(client.folders.map((f) => (f === 'p2' ? '2' : f)))]
          this.kv.put('d:' + data.device, client)
        }
        this.log('Inbox', 'Reload requested for the selected trial phone', data.device)
        if (!mode.stableInbox) this.hierarchyChanged(data.device)
        else this.wake(this.state())
        return json({ ok: true })
      }
      // Only the authenticated registry can resolve the selected device ID.
      const id = data.device
      const updated = await this.update(current)
      if (!updated.ok) return updated
      const s = this.kv.get<State>('mail')
      if (!s?.mailbox || this.kv.get('revoked:' + id) || current.encrypted !== this.current()?.encrypted)
        return json({}, 409)
      this.kv.put('reload:' + id, true)
      this.log('Inbox', 'Reload requested for one device', id)
      this.wake(s)
      return json({ ok: true })
    }
    if (path === '/_unread-window' && (data.mode === 'include' || data.mode === 'recent')) {
      const r = await this.update(current, undefined, false, data.mode === 'include')
      return r.ok ? this.report() : r
    }
    if (path === '/_resync') {
      const r = await this.update(current, undefined, true)
      return r.ok ? this.report() : r
    }
    if (path === '/_notify') return this.update(current, data.history)
    return json({}, 404)
  }
  private pauseTrial() {
    const mode = this.trial()
    if (mode) {
      this.kv.put('pilot', {
        ...mode,
        version: crypto.randomUUID(),
        organize: false,
        send: 'off',
        drafts: false,
        draftVersion: undefined,
      })
      this.resetViews()
      this.hierarchyChanged(mode.device)
    }
  }
  private async clearMailbox() {
    this.previews = undefined
    this.accessToken = undefined
    for (const ws of this.opened()) ws.close(1008, 'disconnected')
    this.kv.delete('connection')
    this.kv.put('disconnected', true)
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
    this.kv.put('disconnected', true)
  }
  async alarm() {
    const connection = this.current()
    if (connection) {
      if (this.trial()) {
        invalidate(this.kv)
        this.wake(this.state())
      }
      await this.update(connection)
      return
    }
    const job = this.kv.get<Scheduled>('job')
    if (!job) return
    if (job.due > Date.now()) {
      await this.ctx.storage.setAlarm(job.due)
      return
    }
    this.kv.delete('job')
    this.deliver(job.draft, this.state())
  }
  private async consoleRequest(path: string, req: Request) {
    const payload = path === '/api/deliver' ? await req.json<Draft & { delay: number }>() : undefined
    const s = this.state()
    const job = this.kv.get<Scheduled>('job')
    if (path === '/api/status') {
      const listeners = this.opened().map((ws) => {
        const m = ws.deserializeAttachment() as Listener
        return { device: m.device.slice(0, 6), start: m.start, seconds: m.seconds }
      })
      return json({
        listeners,
        scroll: scrollReport(this.experiment()),
        events: this.kv.get<Entry[]>('events') ?? [],
        job: job ? { due: job.due, subject: job.draft.subject } : null,
        messages: s.messages
          .filter((m) => m.folder === '2')
          .map((m) => ({
            subject: m.subject,
            date: m.date,
            read: m.read,
            file: info(m)?.name,
            bytes: info(m)?.bytes,
          })),
      })
    }
    if (path === '/api/cancel') {
      this.kv.delete('job')
      await this.ctx.storage.deleteAlarm()
      this.log('Timer', 'Delivery cancelled')
      return json({ ok: true })
    }
    const d = payload!
    if (!validDraft(d) || ![0, 30, 90, 600, 1200].includes(d.delay))
      return json({ error: 'Check subject, message and delay.' }, 400)
    if (!d.delay) return json({ listening: this.deliver(d, s) })
    if (job) return json({ error: 'Cancel the current timer before scheduling another.' }, 409)
    const due = Date.now() + d.delay * 1000
    this.kv.put('job', { draft: d, due })
    await this.ctx.storage.setAlarm(due)
    this.log('Timer', 'Delivery scheduled in ' + d.delay + 's')
    return json({ due })
  }
  private async syncInbox(
    n: Tag | undefined,
    id: string,
    connection: Connection,
    active: () => boolean,
    token: () => Promise<string>,
    signal: Signal,
  ) {
    if (!active()) return json({}, 401)
    const collections = all(sub(n, 'Collections'), 'Collection')
    const inbox = collections.find((c) => get(c, 'CollectionId') === '2')
    if (this.kv.get('reload:' + id) && (inbox || !n)) {
      // Exchange status 3 tells Mail to restart this collection with key 0.
      // A client already requesting key 0 needs no error. Never loop on it.
      this.kv.delete('reload:' + id)
      if (!inbox || get(inbox, 'SyncKey') !== '0') {
        const c = this.client(id)
        c.keys['2'] = 0
        this.kv.put('d:' + id, c)
        this.log('Sync', 'Asked Mail to reload the Inbox', id)
        return reply(
          A(
            'Sync',
            A('Collections', A('Collection', A('SyncKey', 0), A('CollectionId', '2'), A('Status', 3))),
          ),
        )
      }
    }
    const filter = filterOf(inbox)
    if (filter === -1 || collections.filter((col) => get(col, 'CollectionId') === '2').length > 1)
      return reply(A('Sync', A('Status', 13)))
    const localKey = inboxKey(id)
    const saved = this.kv.get<State>(localKey)
    // Clients without an explicit age option use the shared 36-item head.
    // Fork its ID mapping once, keeping existing ServerIds and attachment refs.
    const local = saved ?? (filter !== undefined ? this.kv.get<State>('mail') : undefined)
    const initial = get(inbox, 'SyncKey') === '0'
    const granted = local && plan(local, this.client(id), n, inbox, signal)
    let saveLocal = !!local && (!saved || initial || !!granted || local.history!.updated === 0)
    const refreshLocal = async (force = false) => {
      if (!local) return
      const health = this.health(),
        seq = health.sequence ?? 0
      const h = local.history!
      const consent = connection.writeAfter === undefined ? undefined : hash(connection.encrypted)
      const changed = !!saved && h.consent !== consent
      if (!saved || changed) {
        h.consent = consent
        h.barrier = changed ? local.rev : connection.writeAfter
        saveLocal = true
      }
      const resend = changed || (h.generation >= 0 && (health.resend ?? 0) > h.generation)
      if (force || changed || due(h, seq)) {
        await refreshHistory(await token(), local, !!health.includeOlder, seq, resend && !!saved)
        saveLocal = true
        if (!active()) throw Error('Mailbox changed')
      }
    }
    if (local && !initial) await refreshLocal()
    const requestingChanges =
      !n || collections.some((c) => get(c, 'CollectionId') === '2' && get(c, 'GetChanges') !== '0')
    // An explicit Sync can be the first indication that Gmail has changed.
    // Coalesce consecutive pages and never poll on each Ping or body fetch.
    if (!local && requestingChanges && !this.updating && Date.now() - this.health().last >= 10000) {
      const refreshed = await this.update(connection)
      if (!refreshed.ok) throw Error('Inbox refresh unavailable')
    }
    if (!active()) return json({}, 401)
    // Apply each explicit change once, before rendering. Retrying a stale
    // MIME download below must not reissue a write.
    const results = new Map<Tag, number>()
    const changes = all(sub(inbox, 'Commands'), 'Change')
    if (n && changes.length && connection.writeAfter !== undefined) {
      if (this.updating) return new Response(null, { status: 503, headers: { ...base, 'Retry-After': '5' } })
      const s = local ?? this.kv.get<State>('mail')
      if (!s?.mailbox) return json({}, 401)
      const rev = s.rev
      const beforeUnread = s.messages.filter((m) => !m.read).length
      const writer = this.client(id)
      const canWrite = () => active() && this.current()?.writeAfter === connection.writeAfter
      if (!canWrite()) return json({}, 401)
      this.updating = true
      try {
        await applyReadChanges(
          n,
          s,
          writer,
          s.history?.barrier ?? connection.writeAfter,
          token,
          canWrite,
          results,
        )
      } finally {
        this.updating = false
        if (this.current()?.encrypted === connection.encrypted) {
          if (s.rev !== rev) {
            const shared = local ? this.kv.get<State>('mail')! : s
            if (local) {
              const byId = new Map(shared.messages.map((m) => [m.remote, m]))
              for (const m of local.messages)
                if (m.rev > rev) {
                  const head = byId.get(m.remote)
                  if (head && head.read !== m.read) {
                    head.read = m.read
                    head.rev = ++shared.rev
                  }
                }
            }
            this.kv.put('mail', shared)
            const h = this.health()
            const prior = h.sequence ?? 0
            h.sequence = prior + 1
            // Only exclude the writer if it was already caught up.
            // Other pending work (including older-unread removals)
            // still has to wake an upload-only client.
            const caughtUp =
              rev === writer.keys['2'] &&
              !this.kv.get('reload:' + id) &&
              (!local ||
                (local.history!.generation === prior &&
                  !local.messages.some((m) => m.rev > rev && affectsWindow(local, m, !!h.includeOlder))))
            if (active()) {
              if (local) {
                if (caughtUp) local.history!.generation = h.sequence
                this.kv.put(localKey, local)
              }
              this.kv.put('d:' + id, { ...this.client(id), readAcks: writer.readAcks })
            }
            if (this.trial()) invalidate(this.kv)
            // The next listing reconciles the older-unread window. Do not
            // estimate the global count when there are more than 50 unread.
            if (!h.moreUnread)
              h.unreadTotal = s.messages.filter((m) => !m.read).length + (h.unreadTotal ?? 0) - beforeUnread
            this.kv.put('health', h)
            this.wake(shared, caughtUp ? id : undefined)
          }
          const ok = [...results.values()].filter((x) => x === 1).length
          this.log('Read status', ok + ' of ' + changes.length + ' confirmed in Gmail', id)
        }
      }
    }
    for (let pass = 0; pass < 2; pass++) {
      const state = local ?? this.kv.get<State>('mail')
      if (!state?.mailbox) return json({}, 401)
      const c = this.client(id)
      let root: Tag
      try {
        root = await gmailSync(n, state, c, token, results)
      } catch (e) {
        // A message may have moved out of the Inbox between list and get.
        // Retry a fresh snapshot once, without committing the attempted key.
        if (!(e instanceof StaleMessage) || pass || !active()) throw e
        if (local) await refreshLocal(true)
        else if (!this.updating && !(await this.update(connection)).ok) throw e
        if (!active()) return json({}, 401)
        continue
      }
      if (!active()) return json({}, 401)
      const result = reply(root)
      const cols = all(sub(root, 'Collections'), 'Collection')
      const status = get(root, 'Status') || cols.map((x) => get(x, 'Status')).find((x) => x !== '1')
      if (status) {
        this.log('Sync', 'Exchange status ' + status, id)
        return result
      }
      if (local && saveLocal) {
        this.kv.put(localKey, local)
        if (!initial) this.kv.put('pagingSummary', progress(local)!)
        if (granted) this.log('Inbox paging', 'Window increased to ' + local.history!.depth, id)
      }
      const current = this.client(id)
      this.kv.put('d:' + id, {
        ...current,
        keys: c.keys,
        prefs: c.prefs,
        lastSync: c.lastSync,
        delivered: c.delivered,
        readAcks: c.readAcks,
      })
      const changes = cols.reduce((sum, x) => sum + (sub(x, 'Commands')?.children.length ?? 0), 0)
      const fetched = cols.reduce(
        (sum, x) =>
          sum + all(sub(x, 'Responses'), 'Fetch').filter((op) => !!sub(op, 'ApplicationData')).length,
        0,
      )
      const flags = cols.reduce(
        (sum, x) =>
          sum +
          all(sub(x, 'Commands'), 'Change').filter((op) => !!sub(sub(op, 'ApplicationData'), 'Read')).length,
        0,
      )
      const more = cols.some((x) => !!sub(x, 'MoreAvailable'))
      this.kv.put('lastSync', Date.now())
      if (fetched) this.kv.put('lastFetch', Date.now())
      this.log(
        'Sync',
        changes +
          ' change' +
          (changes === 1 ? '' : 's') +
          ' returned' +
          (flags ? ' · ' + flags + ' read flags' : '') +
          (fetched ? ' · ' + fetched + ' fetched' : '') +
          (more ? ' · more available' : ''),
        id,
      )
      return result
    }
    throw Error('Inbox unavailable')
  }
  async fetch(req: Request) {
    const url = new URL(req.url),
      path = url.pathname,
      id = url.searchParams.get('id') || ''
    if (path === '/_revoke') {
      this.kv.put('revoked:' + id, true)
      if (this.experiment(id)) this.kv.delete('scroll')
      if (this.trial(id)) {
        this.kv.delete('pilot')
        this.resetViews()
      }
      this.kv.delete(inboxKey(id))
      this.kv.delete('pagingSummary')
      this.candidates.delete(id)
      this.kv.delete('d:' + id)
      this.kv.delete('reload:' + id)
      for (const ws of this.opened(id)) ws.close(1008, 'revoked')
      return json({ ok: true })
    }
    if (path.startsWith('/_')) return this.control(path, req)
    const connection = this.current()
    const real = url.searchParams.get('remote') === '1'
    if (real !== Boolean(connection) || this.kv.get('disconnected') || (real && !this.kv.get('mail')))
      return json({}, 401)
    if (id && this.kv.get('revoked:' + id)) return new Response(null, { status: 401 })
    if (path.startsWith('/api/')) return this.consoleRequest(path, req)
    const signal = real ? observe(this.candidates, id) : undefined
    if (path === '/Ping') return this.register(url, this.state(), id)
    const cmd = path.slice(1)
    const bytes = new Uint8Array(await req.arrayBuffer())
    if (this.kv.get('revoked:' + id)) return new Response(null, { status: 401 })
    let n: Tag | undefined
    try {
      n = bytes.length ? decode(bytes) : undefined
      if (n ? n.name !== cmd : cmd !== 'Sync') throw Error()
    } catch {
      this.log(cmd, 'Unsupported request format', id)
      return new Response(null, { status: 400, headers: base })
    }
    if (connection) {
      try {
        const state = this.kv.get<State>('mail')
        if (!state?.mailbox) return json({}, 401)
        const active = () =>
          this.current()?.encrypted === connection.encrypted && !this.kv.get('revoked:' + id)
        const token = () => this.token(connection)
        const mode = this.trial(id)
        if (mode) {
          const queued = Date.now()
          const run = async () => {
            const started = Date.now()
            const pilot = new Pilot({
              timing:
                cmd === 'Find'
                  ? new FindTiming(
                      {
                        received: Number(req.headers.get(receivedHeader)) || queued,
                        queued,
                        started,
                      },
                      this.env.VAULT_KEY,
                      connection.id,
                      id,
                    )
                  : undefined,
              previews: (this.previews ??= new FindCache(this.kv.get<string>('history'))),
              signal,
              mode,
              device: id,
              store: this.ctx.storage,
              writable: connection.writeAfter !== undefined,
              protocol: protocolVersion(url.searchParams.get('protocol')),
              draftFields: mode.drafts && url.searchParams.get('protocol') === '16.0',
              active: () =>
                active() &&
                this.trial(id)?.version === mode.version &&
                this.current()?.writeAfter === connection.writeAfter,
              token,
              older: !!this.health().includeOlder,
              email: state.mailbox!,
              vault: this.env.VAULT_KEY,
              context: connection.id,
              log: (action, note, find) => this.log(action, note, id, find),
            })
            try {
              const result = await pilot.run(n, cmd, url.searchParams.get('multi') === 'true')
              if (!active() || this.trial(id)?.version !== mode.version) return json({}, 409)
              // Offer the current capabilities on a folder-list refresh.
              // Never send X-MS-RP. That would discard local data.
              if (
                cmd === 'FolderSync' &&
                result.ok &&
                (mode.drafts || mode.send !== 'off') &&
                connection.writeAfter !== undefined &&
                this.current()?.writeAfter === connection.writeAfter
              ) {
                for (const [key, value] of Object.entries(trialHeaders(mode.drafts, mode.send !== 'off')))
                  result.headers.set(key, value)
              }
              return result
            } finally {
              if (pilot.changed && active()) {
                this.wake(this.state())
                if (!this.updating) await this.update(connection, undefined, false, undefined, pilot.reads)
              }
            }
          }
          const next = this.queue.then(run)
          this.queue = next.then(
            () => {},
            () => {},
          )
          return await next
        }
        if (isCompose(cmd) || cmd === 'Search' || cmd === 'Find')
          return new Response(null, { status: 403, headers: base })
        if (cmd === 'Sync') {
          const next = this.queue.then(() =>
            this.syncInbox(n, id, connection, () => active() && !this.trial(id), token, signal!),
          )
          this.queue = next.then(
            () => {},
            () => {},
          )
          return await next
        }
        const inboxState = this.kv.get<State>(inboxKey(id)) ?? state
        if (cmd === 'ItemOperations') {
          const { data, type, completed, total } = await gmailItems(
            n!,
            inboxState,
            url.searchParams.get('multi') === 'true',
            token,
          )
          if (!active()) return json({}, 401)
          if (completed) this.kv.put('lastFetch', Date.now())
          this.log(cmd, completed + ' of ' + total + ' items returned', id)
          return new Response(data, { headers: { ...base, 'Content-Type': type } })
        }
        const result = reply(basic(cmd, n!, inboxState))
        this.log(cmd, 'Reply sent', id)
        return result
      } catch (e) {
        const seconds = e instanceof SearchPause ? e.seconds : 60
        if (this.current()?.encrypted === connection.encrypted) {
          if (e instanceof GmailHttpError && e.status === 401) this.accessToken = undefined
          const note =
            (cmd === 'Find' && e instanceof FindFailure) || e instanceof SearchPause
              ? e.message
              : e instanceof GmailHttpError
                ? 'Gmail HTTP ' + e.status
                : 'Unable to load mail'
          this.log(cmd, note + ' · retry in ' + seconds + 's', id)
        }
        return new Response(null, { status: 503, headers: { ...base, 'Retry-After': String(seconds) } })
      }
    }
    if (isCompose(cmd) || cmd === 'Search' || cmd === 'Find') {
      const run = cmd === 'Search' || cmd === 'Find' ? this.experiment(id) : undefined
      if (run) {
        interruptPaging(run)
        noteScrollSearch(run)
        compareEvent(run, 'Search')
        this.kv.put('scroll', run)
      }
      return new Response(null, { status: 403, headers: base })
    }
    // Read storage after the asynchronous body read. Mutations below are
    // synchronous so a concurrent alarm or mail delivery cannot be lost.
    const s = this.state()
    const before = s.rev
    const run = this.experiment(id)
    const views = run ? (run.paging ? [run, run.paging] : [run]) : []
    // Only two uninterrupted, single-folder requests can qualify.
    const collectionsNode = sub(n, 'Collections')
    const solo = !!(
      cmd === 'Sync' &&
      n?.page === 0 &&
      n.children.length === 1 &&
      collectionsNode?.page === 0 &&
      collectionsNode.children.length === 1 &&
      run?.paging &&
      get(sub(collectionsNode, 'Collection'), 'CollectionId') === run.paging.folder
    )
    if (!solo && run && interruptPaging(run)) this.kv.put('scroll', run)
    let result: Tag
    let detail = 'OK'
    if (cmd === 'FolderSync') {
      const c = this.client(id)
      result = scrollFolders(n!, s, run)
      if (get(result, 'Status') === '1') {
        if (c.scrollRefresh) {
          delete c.scrollRefresh
          this.kv.put('d:' + id, c)
        }
        if (run) {
          compareEvent(run, 'FolderSync')
          this.kv.put('scroll', run)
        }
      }
    } else if (cmd === 'Sync') {
      const c = this.client(id)
      if (c.scrollRefresh) return reply(A('Sync', A('Status', 12)))
      const oldKey = run?.synced.key
      let touched = false
      const extra = run && {
        folders: views.map((x) => x.folder),
        respond: (col: Tag) => {
          const view = views.find((x) => x.folder === get(col, 'CollectionId'))!
          const response = scrollPage(view, c, col, Number(get(n, 'WindowSize', '0')), solo)
          touched = true
          return response
        },
      }
      result = sync(n, s, c, undefined, undefined, extra)
      if (
        run &&
        (compareSync(run, n, result, oldKey!, bytes.length, url.searchParams.get('multi') === 'true') ||
          touched)
      )
        this.kv.put('scroll', run)
      this.kv.put('d:' + id, c)
      const collections = all(sub(result, 'Collections'), 'Collection')
      const changes = collections.reduce((sum, x) => sum + (sub(x, 'Commands')?.children.length ?? 0), 0)
      const errors = collections.map((x) => get(x, 'Status')).filter((x) => x !== '1')
      detail = errors.length
        ? 'Status ' + errors.join(', ')
        : changes + ' change' + (changes === 1 ? '' : 's') + ' returned'
      const items = collections.flatMap((col) =>
        ['Commands', 'Responses'].flatMap((k) => sub(col, k)?.children ?? []),
      )
      const data = items.map((x) => sub(x, 'ApplicationData')).filter((x) => !!x)
      const fetched = items.filter((x) => x.name === 'Fetch' && sub(x, 'ApplicationData')).length
      if (fetched && !errors.length)
        detail =
          (changes ? detail + ' · ' : '') + fetched + ' message' + (fetched === 1 ? '' : 's') + ' fetched'
      if (data.length === 1) detail += ' · ' + bodySummary(data[0])
      else if (data.length > 1) {
        const files = data.filter((x) => sub(x, 'Attachments')).length
        if (files) detail += ' · ' + files + ' attachment' + (files === 1 ? '' : 's')
        const mime = data.filter((x) => get(sub(x, 'Body'), 'Type') === '4')
        if (mime.length)
          detail +=
            ' · ' +
            mime.length +
            ' MIME (' +
            mime.filter((x) => get(sub(x, 'Body'), 'Truncated') === '1').length +
            ' partial)'
      }
    } else if (cmd === 'ItemOperations') {
      const multi = url.searchParams.get('multi') === 'true'
      const state = views.reduce((state, x) => scrollItems(x, n!, state), s)
      const { data, type, used, note } = fetchItems(n!, state, multi)
      if (state !== s && run) {
        compareEvent(run, 'ItemOperations')
        this.kv.put('scroll', run)
      }
      this.log(
        cmd,
        note +
          (used ? ' · ' + used.toLocaleString('en-US') + ' bytes · ' + (multi ? 'multipart' : 'inline') : ''),
        id,
      )
      return new Response(data, { headers: { ...base, 'Content-Type': type } })
    } else {
      result = basic(cmd, n!, s)
      if (
        run &&
        cmd === 'GetItemEstimate' &&
        views.map((view) => scrollEstimate(view, n!, result)).some(Boolean)
      ) {
        compareEvent(run, 'GetItemEstimate')
        this.kv.put('scroll', run)
      }
    }
    if (s.rev !== before) {
      this.kv.put('mail', s)
      this.wake(s)
    }
    this.log(cmd, detail, id)
    return reply(result)
  }
  webSocketClose(ws: WebSocket) {
    const m = ws.deserializeAttachment() as Listener
    if (ws.readyState !== WebSocket.CLOSED) ws.close(1000, 'done')
    if (m && Date.now() - m.start >= m.seconds * 1000 - 500) this.log('Ping', 'Heartbeat complete', m.device)
  }
  webSocketError(ws: WebSocket) {
    ws.close(1011, 'retry')
  }
  webSocketMessage(ws: WebSocket) {
    ws.close(1008, 'receive only')
  }
}
// The HTTP request stays open in a regular Worker. Only the attached
// hibernatable socket survives inside the Durable Object during an idle Ping.
async function listen(request: Request, doStub: DurableObjectStub<Mailbox>, url: URL, body: Uint8Array) {
  if (body.length) {
    let n: Tag
    try {
      n = decode(body)
    } catch {
      return ping(4)
    }
    if (n.page !== 13 || n.name !== 'Ping') return ping(4)
    if (sub(n, 'HeartbeatInterval')) url.searchParams.set('seconds', get(n, 'HeartbeatInterval'))
    if (sub(n, 'Folders')) {
      const fs = all(sub(n, 'Folders'), 'Folder').map((c) => get(c, 'Id'))
      if (fs.some((f) => !/^[a-zA-Z0-9]{1,32}$/.test(f))) return ping(7)
      url.searchParams.set('folders', [...new Set(fs)].join(','))
    }
  }
  const response = await doStub.fetch(url, { headers: { Upgrade: 'websocket' } })
  const ws = response.webSocket
  if (!ws) return response
  const seconds = Number(response.headers.get('X-Seconds'))
  return new Promise<Response>((resolve) => {
    let done = false
    function finish(r: Response) {
      if (done) return
      done = true
      clearTimeout(timer)
      request.signal.removeEventListener('abort', abort)
      resolve(r)
      ws!.close(1000, 'finished')
    }
    function abort() {
      finish(new Response(null, { status: 499 }))
    }
    function retry() {
      finish(new Response(null, { status: 503, headers: base }))
    }
    const timer = setTimeout(() => finish(ping(1)), seconds * 1000)
    ws.addEventListener('message', (e) => {
      try {
        const { fs, resumed, hierarchy } = JSON.parse(String(e.data))
        if (hierarchy) return finish(ping(7))
        finish(ping(fs.length ? 2 : 1, fs, undefined, { 'X-Relay-Resumed': resumed ? 'yes' : 'no' }))
      } catch {
        retry()
      }
    })
    ws.addEventListener('error', retry)
    ws.addEventListener('close', retry)
    ws.accept()
    request.signal.addEventListener('abort', abort, { once: true })
    if (request.signal.aborted) abort()
  })
}
async function read(req: Request, max: number) {
  const chunks: Buffer[] = []
  let length = 0
  if (req.body)
    for await (const b of req.body.values()) {
      length += b.length
      if (length > max) return null
      chunks.push(Buffer.from(b))
    }
  return Buffer.concat(chunks)
}
export default {
  async fetch(req, env) {
    const received = Date.now()
    const url = new URL(req.url),
      path = url.pathname,
      auth = req.headers.get('Authorization') || ''
    const fail = (status: number) => new Response(null, { status, headers: base })
    const origin = originFor(url)
    if (!origin) return fail(403)
    const access = env.ACCESS.getByName('registry')
    const headers = { 'X-Relay-Origin': origin, Cookie: req.headers.get('Cookie') || '' }
    const limited = async () =>
      !(await env.AUTH_LIMIT.limit({ key: req.headers.get('CF-Connecting-IP') || 'local' })).success
    const sameSite =
      req.headers.get('Origin') === origin &&
      req.headers.get('Content-Type')?.split(';')[0].trim() === 'application/json'
    if (path === '/oauth/google/callback') {
      if (req.method !== 'GET' || !headers.Cookie || url.search.length > 4096) return fail(403)
      const data = {
        state: url.searchParams.get('state'),
        code: url.searchParams.get('code'),
        denied: url.searchParams.get('error') === 'access_denied' ? 'yes' : '',
      }
      const r = await access.fetch('https://registry/callback', {
        headers,
        method: 'POST',
        body: JSON.stringify(data),
      })
      return new Response(null, {
        status: 303,
        headers: { ...securityHeaders, Location: origin + '/#' + (r.ok ? 'connected' : 'failed') },
      })
    }
    if (path === '/push/gmail') {
      if (req.method !== 'POST') return fail(405)
      const body = await read(req, 8192)
      if (!body) return fail(413)
      let message
      try {
        message = await notification(auth, body.toString())
      } catch {
        return fail(401)
      }
      const r = await access.fetch('https://registry/' + ('probe' in message ? 'setup-event' : 'notify'), {
        method: 'POST',
        body: JSON.stringify(message),
      })
      return fail(r.ok ? 204 : r.status)
    }
    if (path === '/owner/setup-script') {
      if (
        req.method !== 'POST' ||
        !sameSite ||
        !headers.Cookie ||
        !(await access.fetch('https://registry/check', { headers })).ok
      )
        return fail(401)
      return json({ script: setupScript.replaceAll('__RELAY_ORIGIN__', site) })
    }
    if (path.startsWith('/owner/')) {
      if (req.method !== 'POST') return fail(405)
      if (await limited()) return fail(429)
      if (path === '/owner/approve') {
        if (
          req.headers.has('Origin') ||
          !/^Bearer [\w-]{43}$/.test(auth) ||
          !match(hash(auth.slice(7)), env.APPROVE_HASH)
        )
          return fail(401)
        const body = await read(req, 128)
        if (!body) return fail(413)
        return access.fetch('https://registry/approve', { method: 'POST', body })
      }
      if (!sameSite) return fail(403)
      if (
        ![
          'begin',
          'finish',
          'logout',
          'issue',
          'revoke',
          'reload',
          'pilot',
          'scroll',
          'list',
          'config',
          'prepare-project',
          'project-status',
          'device-status',
          'connect',
          'disconnect',
          'resync',
          'health',
          'label-names',
          'export-unread',
          'disable-read-sync',
          'unread-window',
          'capture-unread',
        ].some((k) => path === '/owner/' + k)
      )
        return fail(404)
      const body = await read(req, 16384)
      if (!body) return fail(413)
      const forwarded = new Headers(headers)
      const invitation = req.headers.get('X-Relay-Setup')
      if ((path === '/owner/begin' || path === '/owner/finish') && invitation?.length === 43)
        forwarded.set('X-Relay-Setup', invitation)
      return access.fetch('https://registry' + path, { method: 'POST', headers: forwarded, body })
    }
    if (path === '/' && ['GET', 'HEAD'].includes(req.method)) {
      const nonce = crypto.randomUUID()
      return new Response(page.replaceAll('__RELAY_ORIGIN__', site).replaceAll('__NONCE__', nonce), {
        headers: {
          ...base,
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy':
            "default-src 'none'; script-src 'nonce-" +
            nonce +
            "'; style-src 'nonce-" +
            nonce +
            "'; connect-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
          'Referrer-Policy': 'no-referrer',
          'X-Robots-Tag': 'noindex, nofollow',
          'X-Frame-Options': 'DENY',
        },
      })
    }
    if (['/api/status', '/api/deliver', '/api/cancel'].includes(path)) {
      if (req.method !== (path === '/api/status' ? 'GET' : 'POST')) return fail(405)
      if (req.method === 'POST' && !sameSite) return fail(403)
      if (!headers.Cookie || !(await access.fetch('https://registry/check', { headers })).ok) return fail(401)
      const body = await read(req, 8192)
      if (!body) return fail(413)
      if (path === '/api/deliver') {
        try {
          JSON.parse(body.toString())
        } catch {
          return fail(400)
        }
      }
      return env.MAIL.getByName('demo').fetch('https://mailbox' + path, {
        method: req.method,
        body: body.length ? body : undefined,
      })
    }
    if (!/^\/Microsoft-Server-ActiveSync\/?$/i.test(path)) return fail(404)
    const options = req.method === 'OPTIONS'
    if (options && !auth) return new Response(null, { headers: capabilities })
    const denied = async () =>
      (await limited())
        ? fail(429)
        : new Response(null, {
            status: 401,
            headers: { ...capabilities, 'WWW-Authenticate': 'Basic realm="Mail Relay", charset="UTF-8"' },
          })
    const cred = parseDevice(auth, env.DEVICE_KEY)
    if (!cred) return denied()
    if (!options && req.method !== 'POST') return fail(405)
    let q: ReturnType<typeof query>
    try {
      q = options ? { id: '', multi: false, cmd: '', user: '' } : query(url)
    } catch {
      return fail(400)
    }
    const cmd = acceptedCommands.find((c) => c.toLowerCase() === q.cmd?.toLowerCase())
    if (!options && (!q.id || q.id.length > 128)) return fail(400)
    const unsupported = !options && !cmd
    const id = options ? '' : hash(cred.user + ':' + q.id).slice(0, 32)
    // An unsupported request must never pair a new device. Check credentials
    // without binding, as for OPTIONS, then compare the existing binding.
    const checked = await access.fetch('https://registry/phone', {
      method: 'POST',
      body: JSON.stringify({ ...cred, queryUser: q.user || '', device: unsupported ? '' : id }),
    })
    if (!checked.ok) return unsupported ? fail(501) : denied()
    const { box, bound } = await checked.json<{ box: string; bound?: string }>()
    if (box !== 'demo' && !/^gmail-[\w-]{22}$/.test(box)) return fail(401)
    if (unsupported) {
      if (bound === id && box !== 'demo') {
        const mode = q.cmd?.toLowerCase() === 'resolverecipients' ? 'ResolveRecipients' : undefined
        await env.MAIL.getByName(box).fetch('https://mailbox/_unsupported', {
          method: 'POST',
          body: JSON.stringify({ device: id, mode }),
        })
      }
      return fail(501)
    }
    if (options) {
      if (bound && box !== 'demo') {
        const status = await env.MAIL.getByName(box).fetch('https://mailbox/_capabilities', {
          method: 'POST',
          body: JSON.stringify({ device: bound }),
        })
        if (status.ok) {
          const mode = await status.json<{ trial: boolean; send: boolean; drafts: boolean }>()
          if (mode.trial)
            return new Response(null, {
              headers: {
                ...capabilities,
                ...trialHeaders(mode.drafts, mode.send),
              },
            })
        }
      }
      return new Response(null, { headers: capabilities })
    }
    const target = new URL('https://mailbox/' + cmd)
    target.searchParams.set('id', id)
    // A compact ActiveSync query carries the version in its first byte.
    const version =
      typeof q.version === 'number' ? (q.version / 10).toFixed(1) : req.headers.get('MS-ASProtocolVersion')
    target.searchParams.set('protocol', protocolVersion(version))
    if (box !== 'demo') target.searchParams.set('remote', '1')
    target.searchParams.set(
      'multi',
      String(q.multi || req.headers.get('MS-ASAcceptMultiPart')?.toUpperCase() === 'T'),
    )
    const body = await read(req, isCompose(cmd!) || cmd === 'Sync' ? 6 * 1024 * 1024 + 65536 : 65536)
    if (!body) return fail(413)
    const stub = env.MAIL.getByName(box)
    if (cmd === 'Ping') return listen(req, stub, target, body)
    // The Worker supplies this stamp before auth and body buffering.
    // Never forward a timestamp supplied by the phone.
    const timing = cmd === 'Find' ? { [receivedHeader]: String(received) } : undefined
    return stub.fetch(target, { method: 'POST', body, headers: timing })
  },
} satisfies ExportedHandler<Env>
