import { AsyncLocalStorage } from 'node:async_hooks'
import type { FindInput, FindTiming } from './find-timing.ts'
import type { FindUsage } from './find-cache.ts'
import type { MailSearch } from './folders.ts'
import type { Message, Pref } from './mail.ts'

// The mailbox serializes Find and fetches. Context only applies to the
// matching reads, never a concurrent push, send, or unrelated folder sync.
export const searchScope = new AsyncLocalStorage<SearchBudget>()
export const budgetKey = 'searchBudget'
const limit = 4800
const width = 5000
type Counts = {
  when: number
  updated: number
  total: number
  capped: boolean
  pages: number
  returned: number
  older: number
  previews: number
  synced: number
  reused: number
  threads: number
  fetched: number
  repeat: number
  existing: number
  schema: number
  headers: number
  mime: number
  text: number
  limited: number
  files: number
  raw: number
  full: number
  metadata: number
  hits: number
  units: number
  blocked: number
  failed: number
  reason?: string
}
type BudgetState = {
  bins: [number, number][]
  until: number
  strikes: number
  latest?: Counts
  // Only positions in the last result list. Never sent to the dashboard.
  seen?: number[]
}
export function searchReport(kv: SyncKvStorage) {
  const state = kv.get<BudgetState>(budgetKey)
  if (!state?.latest) return
  return { ...state.latest, retryAt: state.until > Date.now() ? state.until : undefined }
}

export class SearchPause extends Error {
  readonly seconds: number
  constructor(until: number) {
    super('Search paused to protect Gmail quota')
    this.seconds = Math.max(1, Math.ceil((until - Date.now()) / 1000))
  }
}

export type FetchShape = {
  pref?: Pref
  schema?: boolean
  headers?: boolean
  limited?: boolean
  file?: boolean
}
export type TrackFetch = <T>(m: Message, shape: FetchShape, run: () => Promise<T>) => Promise<T>

export class SearchBudget {
  private state?: BudgetState
  private report?: Counts
  private kv: SyncKvStorage
  private timing?: FindTiming
  constructor(kv: SyncKvStorage, timing?: FindTiming) {
    this.timing = timing
    this.kv = kv
  }
  private load() {
    return (this.state ??= this.kv.get<BudgetState>(budgetKey) ?? { bins: [], until: 0, strikes: 0 })
  }
  begin(when: number, input?: FindInput) {
    const s = this.load()
    if (this.timing && input) {
      const now = Date.now()
      const prior = s.bins.reduce((sum, [end, n]) => sum + (end + 60000 > now ? n : 0), 0)
      this.timing.begin(input, prior)
    }
    if (!s.latest || s.latest.when < when) {
      s.latest = {
        when,
        updated: when,
        total: 0,
        capped: false,
        pages: 0,
        returned: 0,
        older: 0,
        previews: 0,
        synced: 0,
        reused: 0,
        threads: 0,
        fetched: 0,
        repeat: 0,
        existing: 0,
        schema: 0,
        headers: 0,
        mime: 0,
        text: 0,
        limited: 0,
        files: 0,
        full: 0,
        raw: 0,
        metadata: 0,
        hits: 0,
        units: 0,
        blocked: 0,
        failed: 0,
      }
      s.seen = []
    }
    this.report = s.latest.when === when ? s.latest : undefined
  }
  page(
    total: number,
    capped: boolean,
    returned: number,
    older: number,
    previews: number,
    synced: number,
    usage?: FindUsage,
  ) {
    if (this.timing) this.timing.dataPage = true
    const r = this.report
    if (!r) return
    r.pages++
    r.total = total
    r.capped = capped
    r.returned += returned
    r.older += older
    r.previews += previews
    r.synced += synced
    r.reused = usage?.reused ?? 0
    r.threads = usage?.threads ?? 0
  }
  async follow<T>(
    entry: MailSearch,
    index: number,
    shape: FetchShape,
    existing: boolean,
    run: () => Promise<T>,
  ) {
    const s = this.load()
    const r = (this.report = s.latest?.when === entry.when ? s.latest : undefined)
    if (r) {
      if (shape.file) r.files++
      else {
        r.fetched++
        if (s.seen?.includes(index)) r.repeat++
        else s.seen?.push(index)
        if (existing) r.existing++
        if (shape.schema) r.schema++
        if (shape.headers) r.headers++
        else if (shape.pref?.type === 4) r.mime++
        else r.text++
        if (shape.limited) r.limited++
      }
    }
    return searchScope.run(this, run)
  }
  hit() {
    if (this.report) this.report.hits++
  }
  // Round bucket expiry up, so no request drops out before 60 seconds.
  // Charge attempts (even failures) before dispatching parallel reads.
  charge(resource: string) {
    const s = this.load(),
      now = Date.now(),
      r = this.report
    const [path, params] = resource.split('?')
    const format = new URLSearchParams(params).get('format')
    const kind = format === 'raw' ? 'raw' : format === 'full' ? 'full' : 'metadata'
    const units =
      path === 'profile'
        ? 1
        : path === 'history'
          ? 2
          : path === 'messages'
            ? 5
            : path.startsWith('threads/')
              ? 40
              : path.includes('/attachments/')
                ? 20
                : kind === 'metadata'
                  ? 20
                  : 60
    s.bins = s.bins.filter(([end]) => end + 60000 > now)
    let used = s.bins.reduce((total, [, n]) => total + n, 0)
    if (used + units > limit) {
      for (const [end, n] of s.bins) {
        s.until = Math.max(s.until, end + 60000)
        used -= n
        if (used + units <= limit) break
      }
    }
    if (s.until > now) {
      if (r) r.blocked++
      throw new SearchPause(s.until)
    }
    const end = (Math.floor(now / width) + 1) * width
    const last = s.bins.at(-1)
    if (last?.[0] === end) last[1] += units
    else s.bins.push([end, units])
    if (this.timing) this.timing.units += units
    if (r) {
      r.units += units
      if (format) r[kind]++
    }
  }
  failure(status: number, reason: string | undefined, retry: string | null) {
    const s = this.load()
    if (this.report) {
      this.report.failed++
      this.report.reason = 'HTTP ' + status + (reason ? ' ' + reason : '')
    }
    if (status !== 429 && !reason) return
    const now = Date.now()
    if (now > s.until + 300000) s.strikes = 0
    if (!s.strikes || now >= s.until) s.strikes = Math.min(5, s.strikes + 1)
    const backoff = 60000 * 2 ** (s.strikes - 1)
    const delay = retry && /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry || '') - now
    s.until = Math.max(s.until, now + backoff, now + Math.min(86400000, delay || 0))
  }
  finish(error?: unknown) {
    if (!this.state) return
    this.timing?.finish(this.kv, !!error)
    if (this.state.latest) this.state.latest.updated = Date.now()
    this.kv.put(budgetKey, this.state)
    if (error && this.state.until > Date.now() && !(error instanceof SearchPause))
      return new SearchPause(this.state.until)
  }
}
