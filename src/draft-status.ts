import { all, get, sub, type Tag } from './codec.ts'
import type { Message } from './mail.ts'
import { hash } from './credentials.ts'
import type { DraftAdjustment, DraftProblem, DraftMarkers, DraftEdit } from './submit.ts'
import { draftFolder } from './folders.ts'

// Only the current trial phone can use this record. Never persist a raw
// header, account, message ID, ClientId, address or message content.
export const draftStatusKey = 'draftStatus'
export type DraftStatus = {
  version?: string
  optionsAt?: number
  folderAt?: number
  folderVersion?: string
  removal?: { time: number; note: string }
  save?: {
    time: number
    command: 'Add' | 'Change'
    version: string
    result: DraftResult
    format?: string
    details?: string
    editNote?: string
  }
}
export type DraftResult =
  | 'No confirmation'
  | 'Check Gmail'
  | 'Invalid draft MIME or sender'
  | DraftProblem
  | 'Gmail confirmed'

// Only describe the structure of a save. No arbitrary field values.
function format(op: Tag) {
  const app = sub(op, 'ApplicationData')
  const body = sub(app, 'Body')
  const type = get(body, 'Type')
  const kind = !body
    ? 'no body'
    : type === '1'
      ? 'text'
      : type === '2'
        ? 'HTML'
        : type === '4'
          ? 'MIME'
          : 'other body'
  const attachments = sub(app, 'Attachments')
  return (
    kind +
    (!attachments
      ? ''
      : attachments.children.length || attachments.value || attachments.opaque
        ? ' with attachment data'
        : ' with empty attachment field')
  )
}

export function protocolVersion(value: string | null) {
  return value && ['2.5', '12.0', '12.1', '14.0', '14.1', '16.0', '16.1'].includes(value) ? value : 'unknown'
}

export function optionsSeen(kv: SyncKvStorage) {
  const last = kv.get<DraftStatus>(draftStatusKey)
  kv.put(draftStatusKey, { ...last, optionsAt: Date.now() })
}

// Record before validating the collection or fetching from Gmail. If a
// save is rejected early it must not look like the phone never tried.
export function observeDrafts(kv: SyncKvStorage, version: string, n?: Tag, repeat?: string[]) {
  const last = kv.get<DraftStatus>(draftStatusKey) ?? {}
  const col = all(sub(n, 'Collections'), 'Collection').find((c) => get(c, 'CollectionId') === draftFolder)
  const changed = last.version !== version
  const folder = col || repeat?.includes(draftFolder)
  if (!folder && !changed) return false
  last.version = version
  if (folder) {
    last.folderAt = Date.now()
    last.folderVersion = version
    const commands = sub(col, 'Commands')?.children ?? []
    const op = commands.find((c) => c.page === 0 && (c.name === 'Add' || c.name === 'Change'))
    if (op) {
      const command = op.name === 'Add' ? 'Add' : 'Change'
      delete last.removal
      last.save = { time: last.folderAt, command, version, format: format(op), result: 'No confirmation' }
    }
  }
  kv.put(draftStatusKey, last)
  return changed
}

export function draftResult(
  kv: SyncKvStorage,
  op: Tag,
  result: DraftResult,
  notes: readonly DraftAdjustment[] = [],
  details?: string,
  editNote?: string,
) {
  const last = kv.get<DraftStatus>(draftStatusKey)
  if (!last?.save) return
  last.save.command = op.name === 'Add' ? 'Add' : 'Change'
  last.save.format = [format(op), ...notes].join(' · ')
  last.save.result = result
  last.save.details = details
  last.save.editNote = editNote
  kv.put(draftStatusKey, last)
}

// Keep comparison data out of owner responses and logs. This single
// per-mailbox record is replaced on each confirmed save and cleared on
// trial changes. A match is diagnostic only, never permission to delete.
export const comparisonKey = 'draftComparison'
const windowMs = 30 * 60 * 1000
type GmailIdentity = { draft: string; revision: string }
type Comparison = {
  at: number
  last: string
  gmail?: GmailIdentity
  previous?: string
  previousAt?: number
  previousGmail?: GmailIdentity
  markers: DraftMarkers
  retired?: string
}
function identity(draft?: string, revision?: string): GmailIdentity | undefined {
  if (draft && revision) return { draft: hash('draft:' + draft), revision: hash('revision:' + revision) }
}
function recent(kv: SyncKvStorage) {
  const pair = kv.get<Comparison>(comparisonKey)
  if (pair && Date.now() - pair.at <= windowMs) return pair
}
export function recordDraftSave(
  kv: SyncKvStorage,
  id: string,
  saved: { draft?: string; message?: string; markers: DraftMarkers; replayed: boolean; reused?: boolean },
  uploadOnly: boolean,
  edit?: DraftEdit,
) {
  if (saved.replayed) return 'Repeated save acknowledged'
  const prior = recent(kv)
  const { markers } = saved
  kv.put(comparisonKey, {
    at: Date.now(),
    last: hash(id),
    gmail: identity(saved.draft, saved.message),
    previous: prior?.last,
    previousAt: prior?.at,
    previousGmail: prior?.gmail,
    ...(edit && { retired: hash(edit.target.id) }),
    markers,
  } satisfies Comparison)
  const previous = edit?.markers ?? prior?.markers
  const compare = (value?: string, earlier?: string) =>
    !value ? 'absent' : !earlier ? 'present' : value === earlier ? 'same' : 'different'
  return [
    uploadOnly ? 'Upload only' : 'Sync with changes',
    ...(edit ? ['Updated same Gmail draft'] : []),
    'Message-ID ' + compare(markers.message, previous?.message),
    'Apple UUID ' + compare(markers.apple, previous?.apple),
    ...(saved.reused ? ['Client ID reused on later sync'] : []),
  ].join(' · ')
}
// A web edit can replace Gmail's message and the relay's ServerId while
// leaving the Gmail draft ID intact. Keep the revision boundary for all
// writes. These comparisons only explain an already blocked operation.
function describeTarget(pair: Comparison | undefined, m?: Message) {
  if (!m) return 'unknown item'
  if (!pair) return 'no recent save'
  const server = hash(m.id)
  const gmail = identity(m.draft, m.remote)
  const saves = [{ label: 'latest save', id: pair.last, saved: pair.gmail }]
  if (pair.previous && pair.previousAt && Date.now() - pair.previousAt <= windowMs)
    saves.push({ label: 'previous save', id: pair.previous, saved: pair.previousGmail })
  // Consecutive Change requests can share a draft and a ServerId.
  // Prefer a complete revision match, even if it is the older save.
  if (gmail) {
    const same = saves.filter((s) => s.saved?.draft === gmail.draft)
    const exact = same.find((s) => s.saved?.revision === gmail.revision)
    if (exact) return exact.label + (exact.id === server ? '' : ' · same Gmail revision · new Mail ID')
    if (same.length) return same[0].label + ' · different Gmail revision'
    if (saves.length === 2 && saves.every((s) => s.saved)) return 'other Gmail draft'
  }
  // Before the upgrade only the Mail ID was available.
  const legacy = saves.find((s) => !s.saved && s.id === server)
  if (legacy) return legacy.label + ' · Mail ID only'
  return 'no matching recent save'
}
// The old Mail item is already gone. Acknowledge only its exact ID,
// without issuing any Gmail mutation.
export function acknowledgeRetired(kv: SyncKvStorage, id: string, tracked = false) {
  const pair = recent(kv)
  if (!id || (!tracked && pair?.retired !== hash(id))) return
  return recordRemoval(kv, 'Old Mail ID retired · Gmail draft kept')
}
export function blockedDraftDelete(kv: SyncKvStorage, m?: Message) {
  return recordRemoval(kv, 'Delete blocked · ' + describeTarget(recent(kv), m))
}
function recordRemoval(kv: SyncKvStorage, note: string) {
  const status = kv.get<DraftStatus>(draftStatusKey) ?? {}
  status.removal = { time: Date.now(), note }
  kv.put(draftStatusKey, status)
  return note
}
