import { recordInbox, deliveryKey } from './delivery.ts'
import { affectsWindow, plan, filterOf, due, refreshHistory, type Signal } from './history.ts'
import { all, sub, get, wire, wbxml, type Tag } from './codec.ts'
import { A, G, M, basic, confirmRead, latest, newState, remove, type Message, type State } from './mail.ts'
import { gmailSync, gmailItems, inView, StaleMessage, viewRead } from './inbox.ts'
import { seal, unseal } from './google.ts'
import {
  folderKey,
  activityFolder,
  inboxFolder,
  view,
  refreshView,
  upgradeLabel,
  insert,
  directory,
  folderSync,
  search,
  searchMessage,
  searchLifetime,
  delivered,
  type View,
  type Tree,
  type Folder,
  type Settings,
  type MailSearch,
} from './folders.ts'
import { changeLabels, deleteAction, moveAction, flagAction, type Action } from './actions.ts'
import { maxDraftEdits, retireMatch, stopMatching } from './draft-match.ts'
import { C, DraftFailure, SendFailure, saveDraft, submit, blockSubmission, type Outbox } from './submit.ts'
import {
  comparisonKey,
  recordDraftSave,
  acknowledgeRetired,
  blockedDraftDelete,
  draftStatusKey,
  draftResult,
  observeDrafts,
} from './draft-status.ts'
import { securityHeaders } from './access.ts'
import { SearchBudget, budgetKey, searchScope, searchReport, type TrackFetch } from './search-budget.ts'
import { timingKey, type FindTiming } from './find-timing.ts'
import { findMail } from './find.ts'
import type { FindCache, FindUsage } from './find-cache.ts'

const reply = (root: Tag) =>
  new Response(wire(root), { headers: { ...securityHeaders, 'Content-Type': wbxml } })
export const isCompose = (name: string) => ['SendMail', 'SmartReply', 'SmartForward'].includes(name)
export function invalidate(kv: SyncKvStorage, ids?: Set<string>) {
  const seq = (kv.get<number>('signal') ?? 0) + 1
  kv.put('signal', seq)
  if (ids) {
    const dirty = kv.get<Record<string, number>>('dirty') ?? {}
    for (const f of kv.get<string[]>('folderIds') ?? []) if (ids.has(f)) dirty[f] = seq
    kv.put('dirty', dirty)
  } else {
    kv.put('generation', seq)
    kv.delete('dirty')
  }
}
function generation(kv: SyncKvStorage, f: string) {
  return kv.get<Record<string, number>>('dirty')?.[f] ?? kv.get<number>('generation') ?? 0
}
export function resetViews(kv: SyncKvStorage) {
  for (const prefix of ['view:', 'search:']) for (const [key] of kv.list({ prefix })) kv.delete(key)
  for (const key of [
    'tree',
    budgetKey,
    timingKey,
    'folderIds',
    'lastFolders',
    'trialInboxReload',
    deliveryKey,
    draftStatusKey,
    comparisonKey,
    'resumeAt',
    'generation',
    'signal',
    'dirty',
    'folderHistory',
    'selfConfirmed',
    'sendStatus',
    'sentProbe7392',
    'sentProbe7395',
  ])
    kv.delete(key)
}

// Only skip a redundant Ping if every event is already known by this
// folder on this login. Existing pending revisions still wake the phone.
export function knownReads(v: View | undefined, reads: Map<string, boolean>, older: boolean) {
  if (!v?.client.readAcks || !reads.size) return false
  for (const [id, read] of reads) {
    const m = v.state.messages.find((item) => item.remote === id)
    if (!m || m.read !== read || v.client.readAcks[m.id]?.rev !== m.rev || affectsWindow(v.state, m, older))
      return false
  }
  return true
}

export function pendingView(kv: SyncKvStorage, f: string) {
  if (f === '2' && kv.get('trialInboxReload')) return true
  const v = kv.get<View>(folderKey(f))
  return !!v && (v.generation !== generation(kv, f) || latest(v.state, f) > (v.client.keys[f] ?? 1))
}
type Options = Outbox & {
  signal?: Signal
  mode: Settings
  writable: boolean
  protocol: string
  draftFields: boolean
  older: boolean
  vault: string
  context: string
  previews: FindCache
  timing?: FindTiming
  log: (action: string, note: string, find?: FindUsage) => void
}
function draftUploadIssue(opt: Options, col: Tag, ops: Tag[], replayOnly: boolean) {
  if (!opt.draftFields) return 'Requires ActiveSync 16.0'
  if (get(col, 'GetChanges') !== '0' || all(col, 'GetChanges').length !== 1)
    return 'Mail requested downloads with the save'
  if (ops.length !== 1) return 'Mail combined multiple draft operations'
  if (ops[0].name !== 'Add') return 'Mail updated an existing draft'
  if (replayOnly) return 'Mail retried an earlier sync'
}

export class Pilot {
  private kv: SyncKvStorage
  private budget: SearchBudget
  private tree: Tree
  private continuation?: string[]
  private opt: Options
  changed = false
  readonly reads = new Map<string, boolean>()
  constructor(opt: Options) {
    this.opt = opt
    this.kv = opt.store.kv
    this.budget = new SearchBudget(this.kv, opt.timing)
    const blob = this.kv.get<string>('tree')
    this.tree = blob ? unseal<Tree>(opt.vault, 'tree:' + opt.context, blob) : { key: '', folders: [] }
  }
  private current() {
    if (!this.opt.active()) throw Error('Trial settings changed')
  }
  private find(id: string) {
    // During an owner-requested rebind the old tree is retained only
    // to compute the FolderSync delta. Do not accept stale Inbox actions.
    if (id === 'p2' && this.opt.mode.stableInbox) return undefined
    return this.tree.folders.find((f) => f.id === id)
  }
  private load(f: string) {
    const saved = this.kv.get<View>(folderKey(f))
    if (saved) {
      upgradeLabel(saved)
      return saved
    }
    const blank = view(this.opt.email, f)
    // Do not reuse an item number after a folder reset or another trial.
    blank.state.rev = Date.now()
    return blank
  }
  private put(v: View) {
    this.current()
    if (v.client.labelMoves?.length) {
      const known = new Set([...v.state.messages, ...v.state.deleted].map((m) => m.id))
      v.client.labelMoves = v.client.labelMoves.filter((id) => known.has(id))
    }
    this.kv.put(folderKey(v.state.view!), v)
  }
  private async refresh(f: Folder, force = false, v = this.load(f.id)) {
    const gen = generation(this.kv, f.id)
    if (f.label === 'INBOX') {
      if (!v.state.history) plan(v.state, v.client, undefined, undefined, undefined)
      if (force || due(v.state.history!, gen)) {
        await refreshHistory(await this.opt.token(), v.state, this.opt.older, gen)
        v.generation = gen
        v.updated = v.state.history!.updated
        this.put(v)
      }
    } else if (force || v.generation !== gen || Date.now() - v.updated >= 10000) {
      await refreshView(await this.opt.token(), v, f, this.opt.mode.limit, this.opt.older, gen)
      this.put(v)
    }
    return v
  }
  private refreshAll() {
    this.current()
    invalidate(this.kv)
    this.changed = true
  }
  private async hierarchy(n: Tag) {
    const tree = await directory(await this.opt.token(), inboxFolder(this.opt.mode))
    const root = folderSync(get(n, 'SyncKey'), this.tree, tree)
    if (get(root, 'Status') === '1') {
      this.current()
      for (const old of this.tree.folders)
        if (!tree.folders.some((f) => f.id === old.id)) this.kv.delete(folderKey(old.id))
      this.kv.put('tree', seal(this.opt.vault, 'tree:' + this.opt.context, tree))
      this.kv.put(
        'folderIds',
        tree.folders.map((f) => f.id),
      )
      const changed = get(sub(root, 'Changes'), 'Count')
      if (changed !== '0') this.kv.delete('lastFolders')
      this.opt.log('FolderSync', tree.folders.length + ' folders · ' + changed + ' changes')
    } else {
      this.kv.delete('lastFolders')
      this.opt.log('FolderSync', 'Requested a fresh folder list')
    }
    return reply(root)
  }
  private name(f: Folder) {
    return activityFolder(f, this.opt.context)
  }
  private async apply(v: View, m: Message, action: Action | undefined, route = '') {
    if (!action) {
      this.opt.log('Mail action', 'Unsupported or ambiguous request blocked')
      return
    }
    if (!this.opt.writable || (!this.opt.mode.organize && action.kind !== 'Read status')) {
      this.opt.log('Preview', action.kind + ' · blocked')
      return
    }
    const labels = await changeLabels(m, action, await this.opt.token(), this.opt.active)
    if (!labels) return
    if (m.sentAsRead && action.add?.includes('UNREAD')) delete m.sentAsRead
    const displayedRead = viewRead(m, !labels.includes('UNREAD'))
    if (
      (action.kind === 'Read status' || action.kind === 'Change star') &&
      m.read === displayedRead &&
      !!m.starred === labels.includes('STARRED')
    )
      return labels
    const sameFolder = inView(m.label!, labels)
    const starChanged = !!m.starred !== labels.includes('STARRED')
    const read = action.add?.includes('UNREAD') || action.drop?.includes('UNREAD')
    const ownRead = sameFolder && read && !!m.remote
    if (ownRead && !starChanged) {
      // Refresh other copies, preserving any existing invalidation here.
      // An older unread item may leave the Inbox window after a read.
      this.current()
      const windowChange = affectsWindow(v.state, m, this.opt.older)
      const others = this.tree.folders.filter(
        (f) => (f.id !== m.folder || windowChange) && f.label && inView(f.label, labels),
      )
      invalidate(this.kv, new Set(others.map((f) => f.id)))
      this.changed = true
      this.reads.set(m.remote!, !labels.includes('UNREAD'))
    } else this.refreshAll()
    this.opt.log(
      'Mail action',
      action.kind +
        ' · confirmed' +
        route +
        (ownRead ? ' · ' + this.name(this.find(m.folder)!) + ' · no read echo' : ''),
    )
    if (!sameFolder) remove(v.state, m)
    else {
      m.read = displayedRead
      m.starred = labels.includes('STARRED')
      m.rev = ++v.state.rev
      if (ownRead) confirmRead(v.client, m, v.client.keys[m.folder], starChanged)
    }
    this.put(v)
    return labels
  }
  private async moves(n: Tag) {
    const ops = all(n, 'Move')
    if (n.page !== 5 || !ops.length || ops.length > 8)
      return reply(M('MoveItems', M('Response', M('Status', 5))))
    const out: Tag[] = []
    for (const op of ops) {
      const id = get(op, 'SrcMsgId')
      const src = this.find(get(op, 'SrcFldId')),
        dst = this.find(get(op, 'DstFldId'))
      const response = (status: number, newId?: string) =>
        M('Response', M('SrcMsgId', id), M('Status', status), newId ? M('DstMsgId', newId) : undefined)
      if (!src || op.page !== 5 || op.children.length !== 3) {
        this.opt.log('MoveItems', 'Source folder unavailable or invalid')
        out.push(response(1))
        continue
      }
      if (!dst || src.id === dst.id) {
        this.opt.log('MoveItems', dst ? 'Same folder' : 'Destination folder unavailable')
        out.push(response(dst ? 4 : 2))
        continue
      }
      const v = this.load(src.id),
        m = delivered(v, id)
      if (!m) {
        this.opt.log('MoveItems', 'Source item unavailable or out of date')
        out.push(response(1))
        continue
      }
      const route = ' · ' + this.name(src) + ' → ' + this.name(dst)
      const labels = await this.apply(v, m, moveAction(src, dst), route)
      if (!labels || !inView(dst.label, labels)) {
        // The destination exists. Status 2 would tell Mail it is invalid.
        out.push(response(5))
        continue
      }
      const target = this.load(dst.id)
      const copy =
        target.state.messages.find((x) => x.remote === m.remote) ??
        insert(target.state, dst.label, m.remote!, !labels.includes('UNREAD'), labels.includes('STARRED'))
      const moves = target.client.labelMoves
      if (moves && !moves.includes(copy.id)) moves.push(copy.id)
      this.put(target)
      out.push(response(3, copy.id))
    }
    return reply(M('MoveItems', ...out))
  }
  private async operations(col: Tag, v: View, f: Folder) {
    const results = new Map<Tag, number | string>()
    const ops = sub(col, 'Commands')?.children ?? []
    const draftVersion = this.opt.mode.draftVersion ?? this.opt.mode.version
    const key = get(col, 'SyncKey')
    const replayOnly = key !== String(v.client.keys[f.id])
    const retryAdd =
      f.label === 'DRAFT' &&
      key === String(v.client.delivered?.previous) &&
      ops.length === 1 &&
      ops[0].name === 'Add'
    if (
      !ops.length ||
      ops.length > 10 ||
      (replayOnly && !retryAdd) ||
      key === '0' ||
      col.page !== 0 ||
      all(col, 'Commands').length !== 1 ||
      all(col, 'SyncKey').length !== 1 ||
      all(col, 'CollectionId').length !== 1
    ) {
      const save = ops.find((op) => op.name === 'Add' || op.name === 'Change')
      if (
        save &&
        f.label === 'DRAFT' &&
        this.opt.mode.drafts &&
        (key === '0' || key !== String(v.client.keys[f.id]))
      )
        draftResult(this.kv, save, 'Sync key mismatch')
      return results
    }
    for (const op of ops) {
      if (op.page !== 0 || !['Add', 'Delete', 'Change'].includes(op.name)) continue
      const id = get(op, 'ServerId')
      const m = delivered(v, id)
      if (f.label === 'DRAFT' && op.name === 'Delete' && this.opt.mode.drafts && this.opt.writable) {
        const single = all(op, 'ServerId').length === 1
        if (single && m) stopMatching(v, id)
        const retired =
          single && !m && v.state.deleted.some((d) => d.id === id && d.folder === f.id)
            ? acknowledgeRetired(this.kv, id, retireMatch(v, draftVersion, id))
            : undefined
        this.opt.log('Drafts', retired ?? blockedDraftDelete(this.kv, single ? m : undefined))
        results.set(op, retired ? 1 : single && m ? 6 : 8)
        continue
      }
      if (op.name !== 'Add' && (!m || all(op, 'ServerId').length !== 1)) {
        if (op.name === 'Change' && f.label === 'DRAFT' && this.opt.mode.drafts)
          draftResult(this.kv, op, 'Stale draft')
        continue
      }
      if (f.label === 'DRAFT' && op.name !== 'Delete') {
        if (!this.opt.mode.drafts || !this.opt.writable) {
          this.opt.log('Preview', 'Draft save · blocked')
          continue
        }
        const uploadOnly = get(col, 'GetChanges') === '0'
        let saved: Awaited<ReturnType<typeof saveDraft>>
        try {
          if (
            op.name === 'Add' &&
            ops.some(
              (other) =>
                other !== op && other.name === 'Add' && get(other, 'ClientId') === get(op, 'ClientId'),
            )
          )
            throw new DraftFailure('Invalid draft command')
          // draftAdds survives until sync() consumes this request. An
          // acknowledged page can also retire an Add it delivered earlier.
          // Require the exact removal in this page and its prior delivery.
          // Never advance past an Add still queued behind other items.
          const page = v.client.delivered
          const addKey =
            op.name === 'Add' &&
            !replayOnly &&
            page?.key === Number(key) &&
            (v.client.draftAdds ?? []).every(
              (id) =>
                page.ids.includes(id) ||
                (page.before.includes(id) &&
                  v.state.deleted.some(
                    (d) => d.id === id && d.folder === f.id && d.rev > page.previous && d.rev <= page.key,
                  )),
            )
              ? page.key
              : undefined
          saved = await saveDraft(this.opt, op, m, replayOnly, addKey, {
            view: v,
            version: draftVersion,
            issue: draftUploadIssue(this.opt, col, ops, replayOnly),
          })
          if (
            saved.replayed &&
            !v.state.messages.some((item) => item.remote === saved.message && item.draft === saved.draft)
          )
            throw new DraftFailure('Stale draft', 7)
        } catch (e) {
          this.current()
          const failure =
            e instanceof DraftFailure ? e : new DraftFailure('Save unconfirmed · check Gmail', 110)
          draftResult(this.kv, op, failure.reason)
          this.opt.log('Drafts', op.name + ' · ' + failure.reason)
          results.set(op, failure.status)
          continue
        }
        if (!saved.replayed) this.refreshAll()
        let serverId: string
        if (m) {
          // Gmail replaces the draft message on PUT. Keep Mail's ServerId
          // stable so a subsequent save during the same edit can resolve it.
          m.remote = saved.message
          m.draft = saved.draft
          m.draftSavedAt = saved.at
          serverId = m.id
          results.set(op, 1)
        } else {
          const item =
            v.state.messages.find((x) => x.remote === saved.message) ??
            insert(v.state, 'DRAFT', saved.message!, true, false, saved.draft)
          item.draftSavedAt = saved.at
          if (saved.replacement) {
            // The new Add needs a distinct Mail ID, but Gmail kept the
            // draft container. Preserve the original conversation root.
            item.date = saved.replacement.date
            item.replacedDrafts = [
              saved.replacement.remote!,
              ...(saved.replacement.replacedDrafts ?? []),
            ].slice(0, maxDraftEdits)
            remove(v.state, saved.replacement)
          }
          saved.tracking?.confirmed?.(item)
          serverId = item.id
          results.set(op, item.id)
        }
        this.put(v)
        const details = recordDraftSave(this.kv, serverId, saved, uploadOnly, saved.edit)
        draftResult(this.kv, op, 'Gmail confirmed', saved.notes, details, saved.editNote)
        this.opt.log(
          'Drafts',
          [op.name, saved.replayed ? 'Retry acknowledged' : 'Gmail confirmed', details, saved.tracking?.note]
            .filter(Boolean)
            .join(' · '),
        )
      } else if (m && op.name !== 'Add') {
        const action = op.name === 'Delete' ? deleteAction(f, col) : flagAction(op)
        // A client may repeat the Sent display flag alongside a star.
        // Never translate that local Read=1 into an Inbox read.
        if (m.sentAsRead && action?.drop?.includes('UNREAD')) {
          if (action.kind === 'Read status') {
            results.set(op, 1)
            continue
          }
          action.drop = action.drop.filter((label) => label !== 'UNREAD')
        }
        this.opt.log('ActiveSync', op.name + ' · ' + (action?.kind ?? 'no safe mapping'))
        const done = await this.apply(v, m, action)
        if (done) results.set(op, 1)
      }
    }
    return results
  }
  private async sync(n: Tag | undefined) {
    const cols = n
      ? all(sub(n, 'Collections'), 'Collection')
      : (this.kv.get<string[]>('lastFolders') ?? []).map((f) =>
          A('Collection', A('CollectionId', f), A('SyncKey', this.load(f).client.keys[f] ?? 0)),
        )
    if (!n && !cols.length) {
      this.opt.log('Sync', 'No cached folders · explicit Sync requested')
      return reply(A('Sync', A('Status', 16)))
    }
    const names = cols.map((c) => get(c, 'CollectionId'))
    const opCount = cols.reduce((a, c) => a + (sub(c, 'Commands')?.children.length ?? 0), 0)
    if (
      (n && n.page !== 0) ||
      !cols.length ||
      cols.length > 32 ||
      opCount > 10 ||
      new Set(names).size !== names.length ||
      (opCount && cols.length > 3)
    )
      return reply(A('Sync', A('Status', 13)))
    if (cols.some((col) => get(col, 'CollectionId') === inboxFolder(this.opt.mode) && filterOf(col) === -1))
      return reply(A('Sync', A('Status', 13)))
    if (!names.every((f) => this.find(f))) {
      this.opt.log(
        'Sync',
        names.includes('2') && !this.opt.mode.stableInbox
          ? 'Original Inbox requested · refresh folder list'
          : 'Unknown folder · refresh folder list',
      )
      return reply(A('Sync', A('Status', 12)))
    }
    const out: Tag[] = []
    const commits: View[] = []
    const checked = new Set<string>()
    let bodies = 0,
      checks = 0
    // Rotate the work queue after a limited batch. Keep the response in
    // request order and let already-current collections finish immediately.
    const start = Math.max(0, names.indexOf(this.kv.get<string>('resumeAt') ?? ''))
    let deferred = ''
    for (const col of [...cols.slice(start), ...cols.slice(0, start)]) {
      const f = this.find(get(col, 'CollectionId'))!
      const initial = get(col, 'SyncKey') === '0'
      // A phone can initialize many folders in one request. A key-zero
      // handshake needs no Gmail lookup. Defer extra nonempty pages.
      const cached = this.load(f.id)
      // Never treat a standard Inbox key (or a key from before Reload)
      // as an acknowledged page of the trial. Ask for the Inbox alone
      // to be initialized again, before processing any client commands.
      const key = get(col, 'SyncKey')
      if (
        f.label === 'INBOX' &&
        !initial &&
        (this.kv.get('trialInboxReload') ||
          !cached.client.keys[f.id] ||
          (key !== String(cached.client.keys[f.id]) &&
            key !== String(cached.client.delivered?.previous ?? -1)))
      ) {
        out.push(A('Collection', A('SyncKey', 0), A('CollectionId', f.id), A('Status', 3)))
        continue
      }
      const grant = f.label === 'INBOX' && plan(cached.state, cached.client, n, col, this.opt.signal)
      const stale = cached.state.history
        ? due(cached.state.history, generation(this.kv, f.id))
        : cached.generation !== generation(this.kv, f.id) || Date.now() - cached.updated >= 10000
      const pending = latest(cached.state, f.id) > Number(get(col, 'SyncKey'))
      const limited =
        !initial && !sub(col, 'Commands') && ((checks >= 6 && stale) || (bodies >= 4 && (pending || stale)))
      if (limited) {
        deferred ||= f.id
        out.push(
          A(
            'Collection',
            A('SyncKey', get(col, 'SyncKey')),
            A('CollectionId', f.id),
            A('Status', 1),
            A('MoreAvailable'),
          ),
        )
        continue
      }
      if (!initial && stale) {
        checks++
        checked.add(f.id)
      }
      let v = initial || !stale ? cached : await this.refresh(f, false, cached)
      if (grant) this.opt.log('Inbox paging', 'Window increased to ' + v.state.history!.depth)
      const results = await this.operations(col, v, f)
      const req = A('Sync', A('Collections', col))
      const render = () =>
        gmailSync(
          req,
          v.state,
          v.client,
          this.opt.token,
          results,
          this.opt.draftFields,
          (folder, id) => this.findHit(folder, id),
          this.opt.previews.seed,
          this.track,
          this.opt.previews,
        )
      let result: Tag
      try {
        result = await render()
      } catch (e) {
        if (!(e instanceof StaleMessage)) throw e
        checked.add(f.id)
        v = await this.refresh(f, true)
        result = await render()
      }
      const part = sub(sub(result, 'Collections'), 'Collection')
      if (!part) return reply(result)
      bodies += all(sub(part, 'Commands'), 'Add').length + all(sub(part, 'Responses'), 'Fetch').length
      if (get(part, 'Status') === '1') commits.push(v)
      out.push(part)
    }
    this.current()
    const position = (c: Tag) => names.indexOf(get(c, 'CollectionId'))
    out.sort((a, b) => position(a) - position(b))
    const response = reply(A('Sync', A('Collections', ...out)))
    this.kv.put('resumeAt', deferred)
    for (const v of commits) this.put(v)
    if (out.every((part) => get(part, 'Status') === '1')) this.continuation = names
    if (
      cols.some((c) => get(c, 'CollectionId') === '2' && get(c, 'SyncKey') === '0') &&
      commits.some((v) => v.state.view === '2')
    )
      this.kv.delete('trialInboxReload')
    this.kv.put('lastSync', Date.now())
    const inbox = inboxFolder(this.opt.mode)
    const index = names.indexOf(inbox)
    if (index >= 0) recordInbox(this.kv, n ? cols[index] : undefined, out[index], checked.has(inbox))
    // The body budget counts Add and Fetch only. Show actual folder
    // changes in the log, including responses containing only removals.
    const summaries = out.map((c) => {
      const id = get(c, 'CollectionId')
      const commands = sub(c, 'Commands')
      const additions = all(commands, 'Add')
      const adds = additions.length
      const sent = id === 'p5' && commits.find((v) => v.state.view === id)
      const shownRead =
        sent &&
        additions.filter((op) =>
          sent.state.messages.some((m) => m.sentAsRead && m.id === get(op, 'ServerId')),
        ).length
      const changed = all(commands, 'Change').length
      const removed = all(commands, 'Delete').length + all(commands, 'SoftDelete').length
      const fetched = all(sub(c, 'Responses'), 'Fetch').filter((r) => sub(r, 'ApplicationData')).length
      const status = get(c, 'Status')
      const changes = [
        adds && adds + ' added',
        shownRead && shownRead + ' shown as read',
        changed && changed + ' updated',
        removed && removed + ' removed',
        fetched && fetched + ' fetched',
      ].filter(Boolean)
      const result = status !== '1' ? 'status ' + status : changes.join(', ') || 'no changes'
      const source = checked.has(id)
        ? 'Gmail checked'
        : cols.find((col) => get(col, 'CollectionId') === id && get(col, 'SyncKey') === '0')
          ? 'starting sync'
          : 'cached'
      return {
        priority: status !== '1' || removed ? 2 : changes.length ? 1 : 0,
        note:
          this.name(this.find(id)!) +
          ' · ' +
          source +
          ' · ' +
          result +
          (sub(c, 'MoreAvailable') ? ' · more' : ''),
      }
    })
    summaries.sort((a, b) => b.priority - a.priority)
    this.opt.log(
      'Sync',
      (n ? '' : 'Repeat · ') +
        summaries
          .slice(0, 3)
          .map((s) => s.note)
          .join(' / ') +
        (out.length > 3 ? ' · ' + (out.length - 3) + ' other folders' : ''),
    )
    return response
  }
  private searches?: MailSearch[]
  private recent() {
    this.searches ??= [...this.kv.list<MailSearch>({ prefix: 'search:' })]
      .map(([, v]) => v)
      .filter((v) => v.when > Date.now() - searchLifetime)
      .sort((a, b) => b.when - a.when)
    return this.searches
  }
  private searchItems(key: string) {
    if (!/^s[a-f0-9]{16}$/.test(key)) return []
    const entry = this.recent().find((v) => v.folder === key)
    if (!entry) return []
    return entry.ids.flatMap((_, i) => {
      const folder = entry.collections?.[i]
      if (entry.collections && (!folder || !this.find(folder))) return []
      return [{ ...searchMessage(entry, i), findLabel: folder ? this.find(folder)?.label : undefined }]
    })
  }
  // Only Fetch may resolve temporary IDs. Keep them out of sync state,
  // delivery acknowledgements and all Gmail mutation paths.
  private findHit(folder: string, id: string) {
    if (!/^(?:s[a-f0-9]{16}:[1-9]\d{0,2}|u[a-f0-9]{24}:1)$/.test(id)) return
    const label = this.find(folder)?.label
    if (!label) return
    for (const entry of this.recent()) {
      if (!entry.collections) continue
      const i = entry.issued
        ? entry.ids.findIndex((_, j) => entry.issued![j] === id)
        : id.startsWith(entry.folder + ':')
          ? Number(id.split(':')[1]) - 1
          : -1
      if (entry.ids[i] && entry.collections[i] === folder)
        return { ...searchMessage(entry, i), findLabel: label }
    }
  }
  private track: TrackFetch = (m, shape, run) => {
    // Avoid scanning old result lists during ordinary folder fetches.
    if (
      m.label !== 'SEARCH' &&
      !this.searches &&
      (searchReport(this.kv)?.when ?? 0) <= Date.now() - searchLifetime
    )
      return run()
    for (const entry of this.recent()) {
      if (!entry.collections) continue
      const i =
        m.label === 'SEARCH' ? (m.folder === entry.folder ? m.created - 1 : -1) : entry.ids.indexOf(m.remote!)
      if (i < 0 || !entry.collections[i]) continue
      if (m.label !== 'SEARCH' && (entry.issued?.[i] !== m.id || entry.collections[i] !== m.folder)) continue
      return this.budget.follow(entry, i, shape, m.label !== 'SEARCH', run)
    }
    return run()
  }
  private messages(n: Tag) {
    const s: State = { ...newState(), mailbox: this.opt.email }
    const ids = new Set<string>()
    for (const op of all(n, 'Fetch').slice(0, 12)) {
      const hit = this.findHit(get(op, 'CollectionId'), get(op, 'ServerId'))
      if (hit) s.messages.push(hit)
      // A Search result can point to an item outside the synced folder.
      // Select the same lookup key gmailItems uses when both IDs arrive.
      const folder =
        get(op, 'FileReference').match(/^g([a-zA-Z0-9]+)\./)?.[1] ||
        get(op, 'LongId').split(':')[0] ||
        (!hit && get(op, 'CollectionId'))
      if (folder) ids.add(folder)
    }
    for (const id of ids) {
      if (this.find(id)) s.messages.push(...this.load(id).state.messages)
      else s.messages.push(...this.searchItems(id))
    }
    return s
  }
  private async compose(n: Tag) {
    // Mail can make several requests for a single user action. A blocked
    // request must not hide a prior success or update its timestamp.
    const report = (result: string, accepted = false) => {
      this.current()
      const time = Date.now()
      const acceptedAt = accepted ? time : this.kv.get<{ acceptedAt?: number }>('sendStatus')?.acceptedAt
      this.kv.put('sendStatus', { time, command: n.name, version: this.opt.protocol, result, acceptedAt })
      this.opt.log(n.name, result)
    }
    const failure = (reason?: string) => {
      const previousAccepted = blockSubmission(this.opt, n)
      if (reason)
        report(previousAccepted ? reason + ' · Gmail accepted an earlier request with this ID' : reason)
      return reply(C(n.name, C('Status', 119)))
    }
    if (!this.opt.writable || this.opt.mode.send === 'off') {
      this.opt.log('Preview', n.name + ' · sending disabled')
      return failure()
    }
    const src = sub(n, 'Source')
    const folder = get(src, 'FolderId'),
      long = get(src, 'LongId')
    const source = long
      ? this.searchItems(long.split(':')[0]).find((m) => m.id === long)
      : this.find(folder)
        ? delivered(this.load(folder), get(src, 'ItemId'))
        : undefined
    if (n.name !== 'SendMail' && !source) return failure('Original message unavailable · refresh Mail')
    let receipt
    try {
      receipt = await submit(this.opt, n, source, this.opt.mode.send === 'self')
    } catch (e) {
      return failure(
        e instanceof SendFailure ? e.message : 'Submission unconfirmed · check Gmail Sent before retrying',
      )
    }
    if (!receipt.replayed) {
      this.refreshAll()
      if (this.opt.mode.send === 'self') this.kv.put('selfConfirmed', true)
    }
    report(
      receipt.replayed ? 'Already accepted by Gmail · retry acknowledged' : 'Gmail accepted the submission',
      !receipt.replayed,
    )
    return new Response(null, { headers: securityHeaders })
  }
  async run(n: Tag | undefined, cmd: string, multi: boolean) {
    try {
      const result = await this.command(n, cmd, multi)
      if (this.opt.active()) this.budget.finish()
      return result
    } catch (e) {
      const pause = this.opt.active() && this.budget.finish(e)
      throw pause || e
    }
  }
  private async command(n: Tag | undefined, cmd: string, multi: boolean) {
    this.current()
    if (this.opt.mode.drafts && this.opt.writable && (cmd === 'Sync' || cmd === 'FolderSync')) {
      const version = this.opt.protocol
      const repeat = cmd === 'Sync' && !n ? this.kv.get<string[]>('lastFolders') : undefined
      if (observeDrafts(this.kv, version, cmd === 'Sync' ? n : undefined, repeat))
        this.opt.log(
          'ActiveSync',
          version === 'unknown' ? 'No recognized version on request' : 'Mail requested version ' + version,
        )
    }
    if (cmd === 'FolderSync') return this.hierarchy(n!)
    if (cmd === 'Settings') {
      const root = basic(cmd, n!, { ...newState(), mailbox: this.opt.email })
      const account = sub(sub(sub(sub(root, 'UserInformation'), 'Get'), 'Accounts'), 'Account')
      const disabled = sub(account, 'SendDisabled')
      if (disabled && this.opt.writable && this.opt.mode.send !== 'off') disabled.value = '0'
      return reply(root)
    }
    if (isCompose(cmd)) return this.compose(n!)
    if (cmd === 'Sync') {
      // An empty Sync is meaningful only after a successful Sync. A
      // rejected folder switch must never reuse the previous folder list.
      this.continuation = undefined
      try {
        return await this.sync(n)
      } finally {
        if (this.opt.active()) {
          if (this.continuation) this.kv.put('lastFolders', this.continuation)
          else this.kv.delete('lastFolders')
        }
      }
    }
    if (cmd === 'MoveItems') return this.moves(n!)
    if (cmd === 'GetItemEstimate') {
      const parts: Tag[] = []
      for (const col of all(sub(n, 'Collections'), 'Collection').slice(0, 10)) {
        const id = get(col, 'CollectionId'),
          f = this.find(id)
        const cached = f ? this.load(f.id) : undefined
        if (cached && f?.label === 'INBOX' && filterOf(col) !== -1 && !cached.state.history)
          plan(cached.state, cached.client, undefined, col, undefined)
        const v = f ? await this.refresh(f, false, cached) : undefined
        const key = Number(get(col, 'SyncKey', '0'))
        const count = v ? [...v.state.messages, ...v.state.deleted].filter((x) => x.rev > key).length : 0
        parts.push(
          G('Response', G('Status', f ? 1 : 2), G('Collection', G('CollectionId', id), G('Estimate', count))),
        )
      }
      return reply(G(cmd, ...parts))
    }
    if (cmd === 'Find') {
      const views = new Map<string, View>()
      const { result, note, usage } = await searchScope.run(this.budget, () =>
        findMail(
          n!,
          this.opt.token,
          this.tree,
          this.kv,
          () => this.current(),
          this.opt.previews,
          (folder, remote) => {
            const label = this.find(folder)?.label
            if (!label || label === 'DRAFT') return
            if (!views.has(folder)) views.set(folder, this.load(folder))
            const v = views.get(folder)!
            const m = v.state.messages.find(
              (m) => m.folder === folder && m.remote === remote && m.label === label,
            )
            return m && delivered(v, m.id)
          },
        ),
      )
      this.current()
      this.opt.log('Find', note, usage)
      return reply(result)
    }
    if (cmd === 'Search') {
      const result = await search(n!, await this.opt.token(), this.tree, this.opt.email, this.kv)
      this.current()
      const store = sub(sub(result, 'Response'), 'Store')
      const status = get(store, 'Status')
      const source = get(sub(n, 'Store'), 'Name').toLowerCase()
      const kind = source === 'mailbox' ? 'Mailbox' : source === 'gal' ? 'Directory' : 'Other store'
      const summary =
        status === '1'
          ? all(store, 'Result').length + ' of ' + get(store, 'Total') + ' returned'
          : 'Store status ' + status
      this.opt.log('Search', kind + ' · ' + summary)
      return reply(result)
    }
    if (cmd === 'ItemOperations') {
      const { data, type, completed, total } = await gmailItems(
        n!,
        this.messages(n!),
        multi,
        this.opt.token,
        this.opt.draftFields,
        this.opt.previews.seed,
        this.track,
        this.opt.previews,
      )
      if (completed) this.kv.put('lastFetch', Date.now())
      this.opt.log(cmd, completed + ' of ' + total + ' returned')
      return new Response(data, { headers: { ...securityHeaders, 'Content-Type': type } })
    }
    return reply(basic(cmd, n!, { ...newState(), mailbox: this.opt.email }))
  }
}
