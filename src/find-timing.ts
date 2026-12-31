import { createHmac } from 'node:crypto'
import { subkey } from './credentials.ts'

export const timingKey = 'findTiming'
export const receivedHeader = 'X-Relay-Find-Received'
export type FindClock = { received: number; queued: number; started: number }
export type FindInput = { id: string; terms: string; folder?: string; start: number; cached: boolean }

type Marker = { id: string; terms: string; folder: string }
type Row = FindClock & {
  marker: Marker
  cached: boolean
  first: number
  last: number
  pages: number
  errors: number
  maxWait: number
  priorUnits: number
  units: number
}

function rows(kv: SyncKvStorage) {
  return (kv.get<Row[]>(timingKey) ?? []).filter((r) => r.started > Date.now() - 86400000)
}

// Only expose timing, counts and equality with the previous first page.
// Markers stay private, even when the dashboard copies recent activity.
export function findTimings(kv: SyncKvStorage) {
  const history = rows(kv)
  return history.map((r, i) => {
    const previous = history[i - 1]?.marker
    return {
      received: r.received,
      queued: r.queued,
      started: r.started,
      first: r.first,
      last: r.last,
      pages: r.pages,
      errors: r.errors,
      maxWait: r.maxWait,
      cached: r.cached,
      priorUnits: r.priorUnits,
      units: r.units,
      sameId: previous && previous.id === r.marker.id,
      sameTerms: previous && previous.terms === r.marker.terms,
      sameFolder: previous && previous.folder === r.marker.folder,
    }
  })
}

// One instance per queued Find request. Range and paging options are
// deliberately excluded from comparisons. Keep only keyed comparisons
// across hibernation, scoped to the paired login and mailbox.
export class FindTiming {
  private clock: FindClock
  private tag: (field: string, value: string) => string
  private marker?: Marker
  private initial = false
  private cached = false
  private priorUnits = 0
  units = 0
  dataPage = false
  constructor(clock: FindClock, vault: string, mailbox: string, device: string) {
    this.clock = clock
    // The vault secret itself only encrypts stored grants and folder trees.
    const key = subkey(vault, 'find-timing')
    this.tag = (field, value) =>
      createHmac('sha256', key)
        .update(JSON.stringify(['find-timing-v1', mailbox, device, field, value]))
        .digest('base64url')
        .slice(0, 22)
  }
  begin(input: FindInput, priorUnits: number) {
    this.initial = input.start === 0
    this.cached = input.cached
    this.priorUnits = priorUnits
    this.marker = {
      id: this.tag('id', input.id),
      terms: this.tag('terms', input.terms),
      folder: this.tag('folder', input.folder ?? ''),
    }
  }
  finish(kv: SyncKvStorage, failed: boolean) {
    const marker = this.marker
    // A probe beyond the final result doesn't extend the time to results.
    if (!marker || (!this.initial && !this.dataPage && !failed)) return
    const now = Date.now()
    const history = rows(kv)
    if (this.initial) {
      history.push({
        ...this.clock,
        marker,
        first: now,
        last: now,
        cached: this.cached,
        pages: 0,
        maxWait: 0,
        errors: 0,
        units: 0,
        priorUnits: this.priorUnits,
      })
    }
    // Interleaved pages should update the search they belong to.
    const row = history.findLast(
      (r) =>
        r.marker.id === marker.id && r.marker.terms === marker.terms && r.marker.folder === marker.folder,
    )
    if (!row) return
    row.last = now
    row.maxWait = Math.max(row.maxWait, this.clock.started - this.clock.queued)
    row.units += this.units
    if (this.dataPage) row.pages++
    if (failed) row.errors++
    kv.put(timingKey, history.slice(-6))
  }
}
