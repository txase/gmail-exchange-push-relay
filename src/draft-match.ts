import { hash } from './credentials.ts'
import { delivered, type View } from './folders.ts'
import type { Message } from './mail.ts'
import type { DraftEdit, DraftMarkers } from './submit.ts'

// Only the paired phone's Drafts view holds these bindings. No subject,
// address, raw header, message body or independent copy of Gmail IDs.
type Binding = {
  apple: string
  until: number
  scope: string
  seen: string[]
  id: string
  revision: string
  pending?: string
  blocked?: boolean
}
export type DraftBook = { version: string; entries: Binding[] }
export type Matching = { view: View; version: string; issue?: string }
type Plan = { note: string; edit?: DraftEdit; confirmed?: (item: Message) => void }

export const maxDraftEdits = 12
const lifetime = 24 * 60 * 60 * 1000
const revision = (item: Message) => hash(JSON.stringify([item.draft, item.remote]))

// A confirmed, separate save with a reused UUID makes that UUID ambiguous.
// Never redirect an old binding to the new copy.
export function planMatch(
  { view, version, issue }: Matching,
  { apple, message }: DraftMarkers,
  scope?: string,
): Plan {
  const now = Date.now()
  if (view.matches?.version !== version) view.matches = { version, entries: [] }
  const book = view.matches
  book.entries = book.entries.filter((e) => e.until > now)
  const entry = book.entries.find((e) => e.apple === apple)
  const separate = (why: string): Plan => ({
    note: 'Saved separately · ' + why,
    confirmed: () => {
      if (entry) entry.blocked = true
    },
  })
  if (issue) return separate(issue)
  if (!apple || !message || !scope) return separate('Incomplete draft identity')
  if (!entry) {
    if (book.entries.length >= 24) return separate('Draft tracking limit reached')
    return {
      note: 'Tracking new draft',
      confirmed: (item) =>
        book.entries.push({
          apple,
          until: now + lifetime,
          scope,
          seen: [message],
          id: item.id,
          revision: revision(item),
        }),
    }
  }
  if (entry.blocked) return separate('Ambiguous draft history')
  if (entry.pending) return separate('Earlier Mail ID still pending')
  if (entry.scope !== scope) return separate('Subject or recipients changed')
  if (entry.seen.includes(message)) return separate('Repeated Message-ID')
  if (entry.seen.length > maxDraftEdits) return separate('Draft edit limit reached')
  const target = delivered(view, entry.id)
  if (
    !target?.draft ||
    !target.remote ||
    !view.client.delivered?.ids.includes(entry.id) ||
    revision(target) !== entry.revision
  )
    return separate('Earlier version unavailable or changed')
  return {
    note: 'Matched body edit',
    edit: { target, until: entry.until, markers: { apple, message: entry.seen.at(-1) } },
    confirmed: (item) => {
      entry.pending = entry.id
      entry.id = item.id
      entry.revision = revision(item)
      entry.seen.push(message)
    },
  }
}

// If Mail attempted to discard the current copy, preserve it in Gmail
// and end automatic replacements for that draft.
export function stopMatching(view: View, id: string) {
  const current = view.matches?.entries.find((e) => e.id === id)
  if (current) current.blocked = true
}

// Called only for an exact Drafts tombstone. Another draft may have
// been saved in the meantime, so the last dashboard entry is insufficient.
export function retireMatch(view: View, version: string, id: string) {
  if (!id || view.matches?.version !== version) return false
  const entry = view.matches.entries.find((e) => e.pending === id && e.until > Date.now())
  if (!entry) return false
  delete entry.pending
  return true
}
