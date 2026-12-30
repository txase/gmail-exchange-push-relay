import { gmail, GmailHttpError, GmailNotFound, TooLarge } from './google.ts'
import { preview, threadPreviews, type Preview } from './inbox.ts'
import type { Message } from './mail.ts'
import { searchLifetime } from './folders.ts'

// Cumulative estimates for completed Find pages. These counters alone may
// accompany the existing result IDs in storage. Costs are Gmail quota units.
export type FindUsage = {
  units: number
  baseline: number
  reused: number
  threads: number
  fallbacks: number
}
export function usageForLists(count: number): FindUsage {
  return { units: count * 5, baseline: count * 5, reused: 0, threads: 0, fallbacks: 0 }
}

type Change = { id?: string }
type Delta = { message?: Change }
type RecordChanges = {
  id?: string
  messages?: Change[]
  messagesAdded?: Delta[]
  messagesDeleted?: Delta[]
  labelsAdded?: Delta[]
  labelsRemoved?: Delta[]
}
type History = { historyId?: string; nextPageToken?: string; history?: RecordChanges[] }
const historyFields =
  'historyId,nextPageToken,history(id,messages(id),messagesAdded(message(id)),messagesDeleted(message(id)),labelsAdded(message(id)),labelsRemoved(message(id)))'
const cursorId = (s?: string): s is string => typeof s === 'string' && /^\d{1,24}$/.test(s)

// No label filter. Moves, deletes and changes to a different label on the
// same message can all affect a later page. An incomplete delta is a miss.
function changedIds(page: History, from: string, head: string) {
  if (
    page.nextPageToken ||
    !cursorId(page.historyId) ||
    BigInt(page.historyId) < BigInt(head) ||
    !page.history?.length
  )
    return
  const ids = new Set<string>()
  let last = BigInt(from)
  for (const row of page.history) {
    if (!cursorId(row.id) || BigInt(row.id) <= last || BigInt(row.id) > BigInt(page.historyId)) return
    last = BigInt(row.id)
    const changes = [...(row.messages ?? [])]
    for (const group of [row.messagesAdded, row.messagesDeleted, row.labelsAdded, row.labelsRemoved])
      for (const item of group ?? []) changes.push(item.message ?? {})
    if (!changes.length) return
    for (const m of changes) {
      if (!m.id) return
      ids.add(m.id)
    }
  }
  return ids
}

function canFallback(e: unknown) {
  return (
    e instanceof GmailNotFound ||
    e instanceof TooLarge ||
    e instanceof SyntaxError ||
    (e instanceof GmailHttpError && e.status === 400)
  )
}

// Finish in-flight reads before the serialized mailbox command ends.
// A failed page must not keep issuing Gmail requests behind a retry.
async function pooled<T>(items: T[], read: (item: T) => Promise<void>) {
  let next = 0
  let failure: unknown
  async function worker() {
    while (next < items.length && !failure) {
      try {
        await read(items[next++])
      } catch (e) {
        failure ??= e
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(5, items.length) }, worker))
  if (failure) throw failure
}

// One instance per mailbox, used inside its serialized ActiveSync queue.
// No timers, background jobs or stored previews. Losing the instance on
// hibernation only costs cache hits. The durable page IDs still work.
export class FindCache {
  private cursor?: string
  private rows = new Map<string, { value: Preview; until: number }>()
  private groups = new Map<string, { threads: Map<string, string>; until: number }>()

  constructor(history?: string) {
    if (cursorId(history)) this.cursor = history
  }

  associate(folder: string, threads: Map<string, string>) {
    this.groups.set(folder, { threads, until: Date.now() + searchLifetime })
    if (this.groups.size > 6) this.groups.delete(this.groups.keys().next().value!)
  }

  private put(id: string, value: Preview) {
    if (
      !this.cursor ||
      value.labels.includes('DRAFT') ||
      value.labels.length > 64 ||
      value.labels.some((l) => l.length > 128)
    )
      return
    this.rows.delete(id)
    this.rows.set(id, { value, until: Date.now() + searchLifetime })
    if (this.rows.size > 200) this.rows.delete(this.rows.keys().next().value!)
  }

  // Sync can supply headers at no extra cost, but keep a Find preview
  // when one exists. A full message may have a different snippet.
  seed = (id: string, value: Preview, history?: string) => {
    // Before the first push, the first message's own revision is also
    // a safe lower bound. If too old, history.list will force a refresh.
    if (!this.cursor && cursorId(history)) this.cursor = history
    if (!this.rows.has(id) && value.date) this.put(id, value)
  }

  private async check(token: string, usage: FindUsage) {
    // The push cursor is a lower bound only. Push can lag or coalesce.
    // Sample the live head before reading any new metadata. Never promote
    // a cache to an unverified cursor on the strength of a push alone.
    usage.units++
    let head: string | undefined
    try {
      head = (await gmail<History>(token, 'profile?fields=historyId')).historyId
    } catch (e) {
      if (!canFallback(e)) throw e
    }
    if (head === this.cursor && cursorId(head)) return
    let changed: Set<string> | undefined
    if (this.cursor && cursorId(head) && BigInt(head) > BigInt(this.cursor) && this.rows.size) {
      usage.units += 2
      try {
        const page = await gmail<History>(
          token,
          'history?startHistoryId=' + this.cursor + '&maxResults=100&fields=' + historyFields,
          undefined,
          128 * 1024,
        )
        changed = changedIds(page, this.cursor, head)
      } catch (e) {
        if (!canFallback(e)) throw e
      }
    }
    if (changed) for (const id of changed) this.rows.delete(id)
    else this.rows.clear()
    this.cursor = cursorId(head) ? head : undefined
  }

  // Gmail message headers are immutable for a message ID. Any consumer
  // using cached labels must additionally validate history with check().
  headers(id: string) {
    const row = this.rows.get(id)
    if (row && row.until > Date.now()) return row.value
  }
  async checked(token: string, id: string) {
    if (!this.headers(id)) return
    await this.check(token, usageForLists(0))
    return this.headers(id)
  }
  private expire() {
    const now = Date.now()
    for (const [id, row] of this.rows) if (row.until <= now) this.rows.delete(id)
    for (const [key, group] of this.groups) if (group.until <= now) this.groups.delete(key)
  }
  async page(
    token: string,
    candidates: Message[],
    folder: string,
    usage: FindUsage,
    start: number,
    checkFiles?: () => Promise<void>,
  ) {
    if (!candidates.length) return []
    this.expire()
    const isCached = (m: Message) => this.rows.has(m.remote!)
    // Keep time to first result short. Mail then walks the remaining
    // ranges sequentially, so use larger pages for those round trips.
    const batch = candidates.slice(0, start === 0 ? 12 : 24)
    const jobs: (() => Promise<void>)[] = []
    if (checkFiles) jobs.push(checkFiles)
    // A stored push cursor can predate this entire cache. Establish a live
    // baseline before the first read, even after hibernation or expiry.
    if (!this.rows.size || batch.some(isCached)) {
      jobs.push(() => this.check(token, usage))
      await pooled(jobs, (job) => job())
      jobs.length = 0
      // History can invalidate any row. Expand only after checking the
      // entire range so a miss never triggers a wider set of Gmail reads.
      this.expire()
      if (candidates.every(isCached)) {
        usage.baseline += 20 * candidates.length
        usage.reused += candidates.length
        return candidates.map((m) => this.rows.get(m.remote!)!.value)
      }
    }

    usage.baseline += 20 * batch.length
    const found = new Map<string, Preview>()
    const threads = this.groups.get(folder)?.threads
    // Never issue a speculative thread read for a page that hasn't been
    // requested. At least three uncached hits must be in the client's range.
    const pending = new Map<string, Set<string>>()
    for (const m of batch) {
      const id = m.remote!
      const cached = this.rows.get(id)
      const thread = threads?.get(id)
      if (cached) {
        found.set(id, cached.value)
        usage.reused++
      } else if (thread) pending.set(thread, new Set())
    }
    // Preserve the 25-item lookahead for thread grouping on mixed pages.
    for (const m of candidates.slice(0, 25)) {
      const id = m.remote!
      const thread = threads?.get(id)
      if (thread && !this.rows.has(id)) pending.get(thread)?.add(id)
    }
    const attempted = new Set<string>()
    const fresh = new Map<string, Preview>()
    // Thread and independent message reads share a single connection
    // limit. Only a missing member has to wait for a thread response.
    for (const [thread, matches] of pending) {
      if (matches.size < 3) continue
      // Only attempt each group once per search, including oversized
      // or incomplete threads. Missing hits use the normal single read.
      for (const [id, t] of threads!)
        if (t === thread) {
          threads!.delete(id)
          if (!this.rows.has(id)) matches.add(id)
        }
      for (const id of matches) attempted.add(id)
      jobs.push(async () => {
        usage.threads++
        usage.units += 40
        try {
          for (const [id, p] of await threadPreviews(token, thread, matches)) fresh.set(id, p)
        } catch (e) {
          if (!canFallback(e)) throw e
        }
      })
    }
    const single = async (m: Message) => {
      const id = m.remote!
      if (attempted.has(id)) usage.fallbacks++
      usage.units += 20
      try {
        fresh.set(id, await preview(token, m))
      } catch (e) {
        if (!(e instanceof GmailNotFound)) throw e
      }
    }
    for (const m of batch) {
      if (!found.has(m.remote!) && !attempted.has(m.remote!)) jobs.push(() => single(m))
    }
    await pooled(jobs, (job) => job())
    await pooled(
      batch.filter((m) => attempted.has(m.remote!) && !fresh.has(m.remote!)),
      single,
    )
    for (const [id, p] of fresh) this.put(id, p)
    return batch.map((m) => found.get(m.remote!) ?? fresh.get(m.remote!))
  }
}
