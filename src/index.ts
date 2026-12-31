import { deliveryEvent, deliveryReport } from './delivery.ts'
import { observe, inboxKey, type Candidate } from './history.ts'
import { protocolVersion } from './draft-status.ts'
import { MailSession, isCompose, invalidate, resetViews, pendingView, knownReads } from './session.ts'
import { deviceStorage } from './device-storage.ts'
import { envelope, envelopeLimit } from './transfer.ts'
import { pruneReceipts } from './submit.ts'
import { FindCache, type FindUsage } from './find-cache.ts'
import { FindTiming, receivedHeader } from './find-timing.ts'
import { FindFailure } from './find.ts'
import { searchReport, SearchPause } from './search-budget.ts'
import { affected, folderKey, inboxFolder, type DeviceSession, type View } from './folders.ts'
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
  TooLarge,
  ConnectionFailure,
  type Grant,
  type Token,
} from './google.ts'
import { snapshot, reconcile } from './inbox.ts'
import page from './index.html'
import setupScript from '../scripts/google-cloud.sh'
import { acceptedCommands, commands, query, wire, decode, get, sub, all, wbxml, type Tag } from './codec.ts'
import { P, newClient, newState, type State, type Client } from './mail.ts'

export interface Env {
  MAIL: DurableObjectNamespace<Mailbox>
  ACCESS: DurableObjectNamespace<Access>
  AUTH_LIMIT: RateLimit
  DEVICE_KEY: string
  APPROVE_HASH: string
  FIRST_OWNER?: string
  VAULT_KEY: string
}
type Connection = { id: string; encrypted: string; authorized?: true; writeAfter?: number }
type Login = { user: string; device: string }
function authorized(c: Connection) {
  // Older installations recorded the revision at which Google granted gmail.modify.
  return c.authorized === true || c.writeAfter !== undefined
}
type Health = {
  resend?: number
  sequence?: number
  includeOlder?: boolean
  unreadTotal?: number
  moreUnread?: boolean
  last: number
  expires: number
  renew: number
  nextCheck?: number
  nextReceiptSweep?: number
  watchIssue?: 'failed' | 'quota'
  limited?: boolean
  failed?: boolean
  needsAuthorization?: boolean
  notified?: number
}
function rateLimited(error: unknown) {
  return error instanceof GmailHttpError
    ? error.quota
    : error instanceof ConnectionFailure && error.status === 429
}
type Entry = { time: number; action: string; note: string; device: string; find?: FindUsage }
type Listener = { device: string; boot: string; start: number; folders: string[]; seconds: number }
const base = {
  ...securityHeaders,
  'MS-Server-ActiveSync': '14.3',
  'X-Content-Type-Options': 'nosniff',
}
const capabilities = {
  ...base,
  'MS-ASProtocolVersions': '14.1,16.0',
  'MS-ASProtocolCommands': commands.join(','),
  Allow: 'OPTIONS, POST',
  Public: 'OPTIONS, POST',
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
export class Mailbox extends DurableObject<Env> {
  private candidates = new Map<string, Candidate>()
  private boot = crypto.randomUUID()
  private get kv() {
    return this.ctx.storage.kv
  }
  private log(action: string, note: string, device = '', find?: FindUsage) {
    const list = this.kv.get<Entry[]>('events') ?? []
    list.unshift({ time: Date.now(), action, note, device, ...(find && { find }) })
    this.kv.put('events', list.slice(0, 50))
  }
  private opened(device?: string) {
    return this.ctx.getWebSockets(device).filter((ws) => ws.readyState === WebSocket.OPEN)
  }
  private client(id: string) {
    return this.kv.get<Client>('d:' + id) ?? newClient()
  }
  // Preserve the existing folder keys and draft bindings in place. Only
  // the original login uses the old unprefixed namespace.
  private sessions(): DeviceSession[] {
    const existing = this.kv.get<DeviceSession[]>('sessions')
    if (existing) return existing
    const old = this.kv.get<DeviceSession & { draftVersion?: string }>('pilot')
    if (!old) return []
    const migrated = [
      {
        device: old.device,
        version: old.draftVersion ?? old.version,
        stableInbox: !!old.stableInbox,
        legacy: true,
      },
    ]
    this.kv.put('sessions', migrated)
    this.kv.delete('pilot')
    return migrated
  }
  private session(id: string) {
    const list = this.sessions()
    const found = list.find((d) => d.device === id)
    if (found) return found
    const client = { device: id, version: crypto.randomUUID(), stableInbox: true }
    this.kv.put('sessions', [...list, client])
    // Inbox-only clients must negotiate a folder tree before any writes.
    this.kv.delete(inboxKey(id))
    this.kv.delete('reload:' + id)
    return client
  }
  private views(client: DeviceSession) {
    return client.legacy ? this.kv : deviceStorage(this.kv, client.device)
  }
  private pending(fs: string[], client: DeviceSession) {
    const views = this.views(client)
    return fs.filter((f) => pendingView(views, f))
  }
  private inboxPing(client: DeviceSession, fs: string[], note: string) {
    if (fs.includes(inboxFolder(client))) deliveryEvent(this.views(client), 'Ping', note)
  }
  private wake() {
    let sent = 0
    for (const ws of this.opened()) {
      const meta = ws.deserializeAttachment() as Listener
      const client = this.sessions().find((d) => d.device === meta.device)
      if (!client) continue
      const fs = this.pending(meta.folders, client)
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
            ' · signaled ' +
            pingFolders(fs),
          meta.device,
        )
        this.inboxPing(client, fs, 'Inbox change signaled')
        sent++
      } catch {
        this.log('Ping', 'Socket disconnected', meta.device)
      }
    }
    return sent
  }
  private register(url: URL, client: DeviceSession) {
    const id = client.device
    const c = this.client(id)
    const h = url.searchParams.get('seconds')
    const seconds = h === null ? c.heartbeat : Number(h)
    const fs = url.searchParams.has('folders')
      ? url.searchParams.get('folders')!.split(',').filter(Boolean)
      : c.folders
    if (seconds === undefined || !fs?.length) return ping(3)
    if (!Number.isSafeInteger(seconds)) return ping(4)
    if (seconds < 60 || seconds > 1800) return ping(5, [], seconds < 60 ? 60 : 1800)
    const views = this.views(client)
    const allowed = views.get<string[]>('folderIds') ?? []
    if (fs.length > 32) return ping(6)
    if (!allowed.includes(inboxFolder(client)) || fs.some((f) => !allowed.includes(f))) {
      views.delete('lastFolders')
      this.log('Ping', 'Folder list refresh requested', id)
      return ping(7)
    }
    c.folders = fs
    c.heartbeat = seconds
    this.kv.put('d:' + id, c)
    for (const prior of this.opened(id)) {
      prior.send('{"fs":[]}')
      prior.close(1000, 'replaced')
    }
    const dirty = this.pending(fs, client)
    if (dirty.length) {
      this.log('Ping', 'Changes waiting · immediate reply' + ' · signaled ' + pingFolders(dirty), id)
      this.inboxPing(client, dirty, 'Inbox change signaled on reconnect')
      return ping(2, dirty)
    }
    if (this.opened().length >= 12) return json({ error: 'Too many listeners' }, 429)
    const pair = new WebSocketPair()
    this.ctx.acceptWebSocket(pair[1], [id])
    pair[1].serializeAttachment({ device: id, boot: this.boot, start: Date.now(), folders: fs, seconds })
    this.log('Ping', 'Listening for ' + seconds + 's' + ' · watching ' + pingFolders(fs), id)
    return new Response(null, { status: 101, webSocket: pair[0], headers: { 'X-Seconds': String(seconds) } })
  }
  private previews?: FindCache
  private queue: Promise<void> = Promise.resolve()
  private updating = false
  private accessToken?: { value: string; until: number; blob: string }
  private current() {
    return this.kv.get<Connection>('connection')
  }
  private health() {
    return this.kv.get<Health>('health') ?? { last: 0, expires: 0, renew: 0 }
  }
  private deviceStatus(id: string) {
    const session = this.sessions().find((d) => d.device === id)
    if (!session) return { synced: false, listening: false }
    const views = this.views(session)
    const inbox = inboxFolder(session)
    const listening = this.opened(id).some((ws) => {
      const m = ws.deserializeAttachment() as Listener
      return m.folders.includes(inbox) && m.start + m.seconds * 1000 > Date.now()
    })
    return {
      synced: !!views.get<View>(folderKey(inbox))?.client.delivered,
      listening,
      lastSync: views.get<number>('lastSync'),
    }
  }
  private deliveryHealth(current: Connection) {
    const h = this.health()
    return {
      last: h.last,
      notified: h.notified,
      expires: h.expires,
      failed: h.failed,
      needsAuthorization: !authorized(current) || !!h.needsAuthorization,
      limited: h.limited,
      nextCheck: h.nextCheck,
      watchIssue: h.watchIssue,
      retryWatchAt: h.watchIssue || !h.expires ? h.renew : undefined,
    }
  }
  private report(current: Connection, logins: Login[]) {
    const devices = logins.map(({ user, device }) => ({ user, ...this.deviceStatus(device) }))
    const delivery = this.sessions()
      .flatMap((client) => {
        const index = logins.findIndex((d) => d.device === client.device)
        if (logins.length && index < 0) return []
        return deliveryReport(this.views(client)).map((e) => ({ ...e, device: index + 1 }))
      })
      // Each login retains 96 entries. Apply the display limit after
      // filtering so a busy client cannot crowd out a quieter one.
      .sort((a, b) => b.time - a.time)
    const events = (this.kv.get<Entry[]>('events') ?? []).map(({ time, action, note, device }) => {
      // Use a position in this report rather than sharing a device identifier.
      // Zero identifies a former login. Never attribute its activity
      // to the remaining device after a revocation.
      const index = device ? logins.findIndex((d) => d.device === device) : -1
      return {
        time,
        action,
        note,
        ...(device && (logins.length !== 1 || index < 0) && { device: index + 1 }),
      }
    })
    const search = searchReport(this.kv)
    return json({
      ...this.deliveryHealth(current),
      devices,
      delivery,
      events,
      search: search && {
        when: search.when,
        units: search.units,
        retryAt: search.retryAt,
        failed: search.failed,
        blocked: search.blocked,
      },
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
    const token = await exchange(g, g).catch((error) => {
      // A rejected refresh grant needs the owner. Transient failures
      // must remain retryable and should not prompt another consent.
      if (
        error instanceof ConnectionFailure &&
        (error.issue === 'code' || error.issue === 'permission') &&
        this.current()?.encrypted === connection.encrypted
      ) {
        this.kv.put('health', { ...this.health(), failed: true, needsAuthorization: true })
      }
      throw error
    })
    if (this.current()?.encrypted !== connection.encrypted) throw Error('Disconnected')
    this.cacheToken(connection, token)
    return token.access_token
  }
  private async update(
    connection: Connection,
    history?: string,
    force = false,
    confirmed?: Map<string, boolean>,
  ) {
    if (this.updating) return json({ error: 'Sync in progress. Try again.' }, 503)
    const previous = this.kv.get<string>('history')
    if (history && previous && BigInt(previous) >= BigInt(history)) return json({ ok: true })
    this.updating = true
    let renewal: Pick<Health, 'expires' | 'renew' | 'watchIssue'> | undefined
    try {
      const same = () => this.current()?.encrypted === connection.encrypted
      const grant = unseal<Grant>(this.env.VAULT_KEY, connection.id, connection.encrypted)
      const token = await this.token(connection)
      const h = this.health()
      if (grant.push && (force || Date.now() >= h.renew)) {
        try {
          h.expires = await watch(token, grant.project)
          h.renew = Math.min(Date.now() + 86400000, h.expires - 3600000)
          delete h.watchIssue
        } catch (error) {
          // A failed renewal does not cancel a still-valid watch.
          h.watchIssue = rateLimited(error) ? 'quota' : 'failed'
          h.renew = Date.now() + 3600000
        }
        // Keep the watch result even if the subsequent Inbox check fails.
        renewal = { expires: h.expires, renew: h.renew, watchIssue: h.watchIssue }
      }
      const [listing, delta] = await Promise.all([
        snapshot(token, !!h.includeOlder),
        this.sessions().length && history && previous ? affected(token, previous) : undefined,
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
      const dirty = !!history || force || s.rev !== rev
      if (dirty) h.sequence = (h.sequence ?? 0) + 1
      if (force) h.resend = h.sequence
      h.last = Date.now()
      // Continue cleanup on existing Inbox checks when outbound mail is idle.
      if (h.last >= (h.nextReceiptSweep ?? 0)) {
        pruneReceipts(this.kv, h.last)
        h.nextReceiptSweep = h.last + 3600000
      }
      h.failed = false
      delete h.limited
      delete h.needsAuthorization
      h.nextCheck = h.last + (h.expires > h.last ? 1800000 : 900000)
      // Frequent checks must not push the advertised watch retry further out.
      if (h.watchIssue && h.renew > h.last) h.nextCheck = Math.min(h.nextCheck, h.renew)
      this.kv.put('health', h)
      if (history || force || s.rev !== rev)
        this.log(
          history ? 'Google push' : 'Gmail',
          listing.ids.length +
            ' in Inbox snapshot · ' +
            (s.rev === rev ? 'Inbox unchanged' : 'Inbox changed'),
        )
      if (dirty)
        for (const client of this.sessions()) {
          const inbox = inboxFolder(client)
          const views = this.views(client)
          const touched = delta && new Set(delta.folders)
          if (touched?.delete('2') || s.rev !== rev) touched?.add(inbox)
          // The write path already invalidated the other copies. Do not
          // invalidate the origin a second time for that same snapshot.
          const reads = delta?.reads ?? confirmed
          const onlyReads =
            reads?.size &&
            !force &&
            s.rev - rev ===
              s.messages.filter((m) => m.rev > rev && m.created <= rev && reads.get(m.remote!) === m.read)
                .length
          // Bound extra view lookups on Free. Large or mixed events
          // use the usual invalidation and still filter exact revisions.
          if (onlyReads && touched && touched.size <= 8) {
            for (const f of touched)
              if (knownReads(views.get<View>(folderKey(f)), reads, !!h.includeOlder)) touched.delete(f)
          }
          if (!onlyReads || !confirmed) invalidate(views, touched)
          const added = s.messages.filter((m) => m.created > rev)
          if (history || added.length) {
            const target = !touched || touched.has(inbox)
            deliveryEvent(
              views,
              history ? 'Google push' : 'Gmail',
              added.length +
                ' new to Inbox snapshot · ' +
                added.filter((m) => !m.read).length +
                ' unread · ' +
                (target ? 'Inbox check requested' : 'No Inbox check requested'),
            )
          }
        }
      if (dirty) this.wake()
      await this.ctx.storage.setAlarm(h.nextCheck)
      return json(h)
    } catch (e) {
      if (this.current()?.encrypted === connection.encrypted) {
        if (e instanceof GmailHttpError && e.status === 401) this.accessToken = undefined
        const nextCheck = Date.now() + 900000
        const limited = rateLimited(e)
        this.kv.put('health', { ...this.health(), ...renewal, failed: true, limited, nextCheck })
        this.log(
          'Gmail',
          limited ? 'Gmail rate limit · retry scheduled' : 'Inbox check failed · retry scheduled',
        )
        await this.ctx.storage.setAlarm(nextCheck)
      }
      return json({ error: 'Gmail unavailable. Check your connection and try again.' }, 503)
    } finally {
      this.updating = false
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
      devices?: Login[]
    }>()
    const current = this.current()
    if (path === '/_device-status' && current && data.device) {
      if (this.kv.get('revoked:' + data.device)) return json({}, 401)
      return json({ paired: true, ...this.deviceStatus(data.device), ...this.deliveryHealth(current) })
    }
    if (path === '/_connect' && data.id && data.encrypted && data.token) {
      if (this.updating || this.kv.get('disconnected')) return json({ error: 'Retry connection.' }, 409)
      const connection: Connection = { id: data.id, encrypted: data.encrypted, authorized: true }
      const grant = unseal<Grant>(this.env.VAULT_KEY, connection.id, connection.encrypted)
      if (!grant.email || !connection.id.startsWith('gmail-') || (current && current.id !== connection.id))
        return json({}, 400)
      // Reconnect in place. Explicit consent must match an existing mailbox.
      const prior = this.kv.get<State>('mail')
      if (current && prior?.mailbox !== grant.email) return json({}, 409)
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
        this.log('Gmail', current ? 'Reconnected' : 'Connected')
      }
      return result
    }
    if (path === '/_disconnect') {
      await this.clearMailbox()
      return json({ ok: true })
    }
    if (!current) return json({}, 404)
    if (path === '/_unsupported' && data.device) {
      if (!this.kv.get('revoked:' + data.device)) {
        const name = data.mode === 'ResolveRecipients' ? data.mode : 'Other command'
        this.log('Unsupported', name + ' · HTTP 501', data.device)
      }
      return json({})
    }
    if (path === '/_health') return this.report(current, data.devices ?? [])
    if (!authorized(current))
      return path === '/_notify' ? json({}) : json({ error: 'Reconnect Gmail to continue.' }, 409)
    if (path === '/_resync') {
      const h = this.health()
      if (h.needsAuthorization) return json({ error: 'Reconnect Gmail to continue.' }, 409)
      if (
        (h.limited && h.nextCheck && h.nextCheck > Date.now()) ||
        (h.watchIssue === 'quota' && h.renew > Date.now())
      )
        return json({ error: 'Google is limiting requests. The relay will retry automatically.' }, 429)
      return this.update(current, undefined, true)
    }
    if (path === '/_notify') return this.update(current, data.history)
    return json({}, 404)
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
    if (!connection || !authorized(connection)) return
    for (const client of this.sessions()) invalidate(this.views(client))
    this.wake()
    await this.update(connection)
  }
  async fetch(req: Request) {
    const url = new URL(req.url),
      path = url.pathname,
      id = url.searchParams.get('id') || ''
    if (path === '/_revoke') {
      this.kv.put('revoked:' + id, true)
      const sessions = this.sessions()
      const client = sessions.find((d) => d.device === id)
      if (client) {
        resetViews(this.views(client))
        this.kv.put(
          'sessions',
          sessions.filter((d) => d !== client),
        )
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
    if (!id || !connection || this.kv.get('disconnected') || this.kv.get('revoked:' + id))
      return json({}, 401)
    if (!authorized(connection)) return json({}, 403)
    const signal = observe(this.candidates, id)
    const session = this.session(id)
    if (path === '/Ping') return this.register(url, session)
    const cmd = path.slice(1)
    try {
      const state = this.kv.get<State>('mail')
      if (!state?.mailbox) return json({}, 401)
      const active = () => this.current()?.encrypted === connection.encrypted && !this.kv.get('revoked:' + id)
      const token = () => this.token(connection)
      const queued = Date.now()
      const run = async () => {
        if (!active()) return json({}, 409)
        // Read inside the mailbox queue so two devices cannot buffer
        // two maximum-sized uploads at once. Ping bypasses this queue.
        let n: Tag | undefined
        try {
          const bytes = await envelope(req, isCompose(cmd) || cmd === 'Sync' ? envelopeLimit : 65536)
          if (!active()) return json({}, 409)
          n = bytes.length ? decode(bytes, 65536) : undefined
          if (n ? n.name !== cmd : cmd !== 'Sync') throw Error()
        } catch (error) {
          if (error instanceof TooLarge) return new Response(null, { status: 413, headers: base })
          this.log(cmd, 'Unsupported request format', id)
          return new Response(null, { status: 400, headers: base })
        }
        const started = Date.now()
        const mail = new MailSession({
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
          session,
          views: this.views(session),
          device: id,
          store: this.ctx.storage,
          protocol: protocolVersion(url.searchParams.get('protocol')),
          draftFields: url.searchParams.get('protocol') === '16.0',
          active,
          token,
          older: !!this.health().includeOlder,
          email: state.mailbox!,
          vault: this.env.VAULT_KEY,
          context: connection.id,
          log: (action, note, find) => this.log(action, note, id, find),
        })
        try {
          const result = await mail.run(n, cmd, url.searchParams.get('multi') === 'true')
          if (!active()) return json({}, 409)
          if (cmd === 'FolderSync' && result.ok) {
            result.headers.set('MS-ASProtocolVersions', capabilities['MS-ASProtocolVersions'])
            result.headers.set('MS-ASProtocolCommands', capabilities['MS-ASProtocolCommands'])
          }
          return result
        } finally {
          if (mail.changed && active()) {
            for (const other of this.sessions()) if (other.device !== id) invalidate(this.views(other))
            this.wake()
            if (!this.updating) await this.update(connection, undefined, false, mail.reads)
          }
        }
      }
      const next = this.queue.then(run)
      this.queue = next.then(
        () => {},
        () => {},
      )
      return await next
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
          'list',
          'config',
          'prepare-project',
          'project-status',
          'device-status',
          'connect',
          'disconnect',
          'resync',
          'health',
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
    if (!/^gmail-[\w-]{22}$/.test(box)) return fail(401)
    if (unsupported) {
      if (bound === id) {
        const mode = q.cmd?.toLowerCase() === 'resolverecipients' ? 'ResolveRecipients' : undefined
        await env.MAIL.getByName(box).fetch('https://mailbox/_unsupported', {
          method: 'POST',
          body: JSON.stringify({ device: id, mode }),
        })
      }
      return fail(501)
    }
    if (options) return new Response(null, { headers: capabilities })
    const target = new URL('https://mailbox/' + cmd)
    target.searchParams.set('id', id)
    // A compact ActiveSync query carries the version in its first byte.
    const version =
      typeof q.version === 'number' ? (q.version / 10).toFixed(1) : req.headers.get('MS-ASProtocolVersion')
    target.searchParams.set('protocol', protocolVersion(version))
    target.searchParams.set(
      'multi',
      String(q.multi || req.headers.get('MS-ASAcceptMultiPart')?.toUpperCase() === 'T'),
    )
    const stub = env.MAIL.getByName(box)
    if (isCompose(cmd!) || cmd === 'Sync') {
      if (Number(req.headers.get('Content-Length')) > envelopeLimit) return fail(413)
      // Pass through the original stream. There is no edge-side MIME copy.
      return stub.fetch(target, { method: 'POST', body: req.body })
    }
    const body = await read(req, 65536)
    if (!body) return fail(413)
    if (cmd === 'Ping') return listen(req, stub, target, body)
    // The Worker supplies this stamp before auth and body buffering.
    // Never forward a timestamp supplied by the phone.
    const timing = cmd === 'Find' ? { [receivedHeader]: String(received) } : undefined
    return stub.fetch(target, { method: 'POST', body, headers: timing })
  },
} satisfies ExportedHandler<Env>
