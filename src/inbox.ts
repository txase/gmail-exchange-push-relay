import { initialDepth } from './history.ts'
import { Buffer } from 'node:buffer'
import { gmail, TooLarge, GmailNotFound } from './google.ts'
import {
  A,
  flagTag,
  B,
  E,
  I,
  add,
  remove,
  prefs,
  sync,
  bodyData,
  type Message,
  type Pref,
  type State,
  type Client,
} from './mail.ts'
import { hash } from './credentials.ts'
import { all, sub, get, page, wire, wbxml, multipart, type Tag, type Source } from './codec.ts'
import { MiB, openField, downloadLimit, sliceSource } from './transfer.ts'
import { base64 } from './mime.ts'
import { bodyText } from './body-text.ts'
import type { FindCache } from './find-cache.ts'
import { searchScope, type TrackFetch } from './search-budget.ts'

// An ActiveSync 16 draft acknowledgement carries the same opaque root
// as subsequent fetches. Gmail's draft ID survives message replacements.
// Scope it to this mailbox, independent of the subject and Gmail thread.
const email2 = page(22)
function draftRoot(m: Message, email: string) {
  if (m.label !== 'DRAFT' || !m.draft) return []
  const id = Buffer.from(hash('draft-root\0' + email + '\0' + m.draft).slice(0, 32), 'hex')
  // MS-ASEMAIL 4.4 uses a 22-byte root. Prefix the 16-byte ID with
  // version 1 and the high five bytes of the FILETIME in network order.
  const index = Buffer.alloc(22)
  index[0] = 1
  const ticks = (BigInt(Date.parse(m.date)) + 11644473600000n) * 10000n
  index.writeUIntBE(Number(ticks >> 24n), 1, 5)
  id.copy(index, 6)
  return [
    { ...email2('ConversationId'), opaque: id },
    { ...email2('ConversationIndex'), opaque: index },
  ]
}

type Part = {
  filename?: string
  mimeType?: string
  headers?: { name: string; value: string }[]
  body?: { attachmentId?: string; size: number; data?: string }
  parts?: Part[]
}
type Mail = {
  id: string
  historyId?: string
  labelIds?: string[]
  payload: Part
  internalDate: string
  snippet?: string
  sizeEstimate: number
}
const bufferedMime = 2 * MiB
const smallFile = 256 * 1024
const textPartLimit = 256 * 1024
const clean = (v = '') => v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
function header(p: Part, name: string) {
  return clean(p.headers?.find((h) => h.name.toLowerCase() === name)?.value)
    .replace(/[\r\n]/g, ' ')
    .slice(0, 2048)
}
function extract(root: Part) {
  const files: Part[] = []
  let plain: Part | undefined, html: Part | undefined
  function walk(p: Part, depth: number) {
    if (depth > 16 || files.length >= 48) return
    if (p.filename || (p.body?.attachmentId && p.mimeType !== 'text/plain' && p.mimeType !== 'text/html')) {
      files.push(p)
    } else if (p.body?.data && (p.mimeType === 'text/plain' || p.mimeType === 'text/html')) {
      if (/^\s*attachment\b/i.test(header(p, 'content-disposition'))) return
      if (p.mimeType === 'text/plain') plain ??= p
      else html ??= p
    } else for (const part of p.parts || []) walk(part, depth + 1)
  }
  walk(root, 0)
  return { files, plain, html }
}
function snippetText(mail: Mail, limit: number) {
  return clean(bodyText(clean(mail.snippet?.slice(0, 4096)), false, limit)).trim()
}
function readableBody(mail: Mail, parts: ReturnType<typeof extract>, limit: number) {
  // Decode only when a text body is needed. A MIME fetch or attachment
  // download should never pay for HTML parsing or use the converted data.
  for (const part of [parts.plain, parts.html]) {
    const data = part?.body?.data
    if (!data) continue
    const input = Buffer.from(data.slice(0, 4 * Math.ceil(textPartLimit / 3)), 'base64url').toString('utf8')
    const text = clean(bodyText(clean(input), part.mimeType === 'text/html', limit))
    if (text.trim()) return text
  }
  return snippetText(mail, limit) || 'Open Gmail to view this message.'
}
function source(b: Buffer): Source {
  return {
    length: b.length,
    *chunks() {
      for (let i = 0; i < b.length; i += 49152) yield b.subarray(i, i + 49152)
    },
  }
}
// messages.list returns IDs, not labels. A second, bounded listing scoped to
// unread Inbox messages tracks read changes without fetching each body.
async function listIds(token: string, unread: boolean) {
  const r = await gmail<{ messages?: { id: string }[]; nextPageToken?: string; resultSizeEstimate?: number }>(
    token,
    'messages?labelIds=INBOX' +
      (unread ? '&labelIds=UNREAD&maxResults=50' : '&maxResults=' + initialDepth) +
      '&fields=messages(id),resultSizeEstimate,nextPageToken',
  )
  if (!r.messages && r.resultSizeEstimate !== 0) throw Error('No snapshot')
  const ids = (r.messages ?? []).map((m) => m.id)
  if (
    ids.length > (unread ? 50 : initialDepth) ||
    ids.some((id) => typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id))
  )
    throw Error('Invalid listing')
  return { ids, more: !!r.nextPageToken }
}
export async function snapshot(token: string, includeOlder = false) {
  const [recent, flags] = await Promise.all([listIds(token, false), listIds(token, true)])
  const unread = new Set(flags.ids)
  const ids = [...new Set([...recent.ids, ...(includeOlder ? unread : [])])]
  return { ids, unread, more: flags.more }
}
export function reconcile(s: State, listing: Awaited<ReturnType<typeof snapshot>>, resend = false) {
  const { ids, unread } = listing
  if (!s.mailbox || ids.length > initialDepth + 50) throw Error('Invalid mailbox snapshot')
  for (const m of [...s.messages]) if (!ids.includes(m.remote!)) remove(s, m)
  for (const remote of ids.slice().reverse()) {
    const read = !unread.has(remote)
    const m = s.messages.find((m) => m.remote === remote)
    if (!m) {
      const added: Message = add(s, { subject: '', body: '', file: 'none' }, '2', read)
      added.remote = remote
    } else if (!s.flagsTracked || resend || m.read !== read) {
      // Earlier releases defaulted stored Gmail flags to false. Backfill
      // both values once even when an existing ID is still unread.
      m.read = read
      m.rev = ++s.rev
    }
  }
  s.flagsTracked = true
}
function fileRef(m: Message, i: number) {
  return 'g' + (m.label ? m.folder + '.' : '') + m.created + '-' + i
}
function endpoint(m: Message) {
  if (!m.remote || !/^[a-zA-Z0-9_-]{1,80}$/.test(m.remote)) throw Error('No Gmail ID')
  return 'messages/' + m.remote
}
export class StaleMessage extends Error {}
// Gmail charges by format even when a fields mask excludes body data.
// Reserve full/raw requests for messages that Mail asks to open.
const previewFields = 'id,labelIds,internalDate,snippet,payload(headers)'
function metadata(fields: string) {
  const params = new URLSearchParams({ format: 'metadata', fields })
  for (const name of ['Subject', 'From', 'To', 'Cc', 'Date', 'Reply-To'])
    params.append('metadataHeaders', name)
  return '?' + params
}
const previewParams = metadata(previewFields)
const threadParams = metadata('id,messages(' + previewFields + ')')
export type Preview = ReturnType<typeof summary>
function summary(mail: Mail) {
  const parts = mail.payload ?? {}
  const date = new Date(mail.internalDate ? Number(mail.internalDate) : Date.parse(header(parts, 'date')))
  return {
    labels: mail.labelIds ?? [],
    from: header(parts, 'from'),
    to: header(parts, 'to'),
    cc: header(parts, 'cc'),
    replyTo: header(parts, 'reply-to'),
    subject: header(parts, 'subject') || '(No subject)',
    date: Number.isFinite(date.getTime()) ? date.toISOString() : undefined,
    snippet: Array.from(snippetText(mail, 255)).slice(0, 255).join(''),
  }
}
export async function preview(token: string, m: Message) {
  const mail = await gmail<Mail>(token, endpoint(m) + previewParams)
  if (mail.id !== m.remote) throw new StaleMessage()
  return summary(mail)
}
export async function threadPreviews(token: string, id: string, matches: Set<string>) {
  const thread = await gmail<{ id: string; messages?: Mail[] }>(
    token,
    'threads/' + id + threadParams,
    undefined,
    256 * 1024,
  )
  const results = new Map<string, Preview>()
  if (thread.id !== id || !Array.isArray(thread.messages)) return results
  for (const m of thread.messages) {
    // A conversation can contain unrelated messages, including other folders.
    if (!matches.has(m.id) || !Array.isArray(m.labelIds) || !m.payload?.headers?.length) continue
    const p = summary(m)
    if (p.date) results.set(m.id, p)
  }
  return results
}
type SavePreview = (id: string, value: Preview, history?: string) => void
export function inView(label: string, labels: string[]) {
  if (label === 'SEARCH') return true
  if (label === 'TRASH' || label === 'SPAM') return labels.includes(label)
  if (labels.includes('TRASH') || labels.includes('SPAM')) return false
  return label === 'ARCHIVE'
    ? !labels.some((x) => ['INBOX', 'DRAFT', 'SENT'].includes(x))
    : labels.includes(label)
}
// Gmail shares one unread flag across labels. Only the new Sent copy
// may start out read. Once Gmail is read, follow later changes normally.
export function viewRead(m: Message, read: boolean) {
  if (read) {
    delete m.newSent
    delete m.sentAsRead
  }
  return read || !!m.sentAsRead
}
// A raw Gmail response has no parsed attachment IDs. Recognize simple
// inline text and the common text + HTML alternative. Any extra part,
// unusual delimiter, filename or disposition needs Gmail's MIME tree.
const inlineType = /^text\/(?:plain|html)(?:\s*;\s*charset\s*=\s*"?[\w.-]+"?)?$/i
function inlineAlternative(data: Buffer, start: number, type: string) {
  const match = /^multipart\/alternative;\s*boundary=(?:"([\w.+_=-]{1,70})"|([\w.+_-]{1,70}))$/i.exec(type)
  if (!match || data.length > 512 * 1024) return false
  const marker = Buffer.from('--' + (match[1] || match[2]))
  let pos = start
  for (const name of ['plain', 'html']) {
    if (!data.subarray(pos, pos + marker.length).equals(marker)) return false
    pos += marker.length
    if (data.toString('latin1', pos, pos + 2) !== '\r\n') return false
    pos += 2
    const end = data.indexOf('\r\n\r\n', pos)
    if (end < 0 || end - pos > 2048) return false
    const headers = data.toString('latin1', pos, end).split('\r\n')
    const types = headers.filter((h) => /^content-type:/i.test(h))
    if (types.length !== 1 || headers.some((h) => !/^content-(type|transfer-encoding):[\t -~]*$/i.test(h)))
      return false
    const value = types[0].slice(13).trim().toLowerCase()
    if (!inlineType.test(value) || !value.startsWith('text/' + name)) return false
    pos = data.indexOf(marker, end + 4)
    if (pos < 2 || data.toString('latin1', pos - 2, pos) !== '\r\n') return false
  }
  const tail = data.subarray(pos + marker.length)
  return tail.length <= 4 && /^--(?:\r\n)?$/.test(tail.toString('latin1'))
}

// Use Gmail's decoded metadata when available. With no cached headers,
// ambiguous, encoded or repeated fields need the structured response.
function simplePayload(data: Buffer, cached?: Preview): Part | undefined {
  const prefix = data.subarray(0, 32768)
  const end = prefix.indexOf('\r\n\r\n')
  if (end < 0) return
  const lines = prefix
    .toString('latin1', 0, end)
    .replace(/\r\n[ \t]+/g, ' ')
    .split('\r\n')
  const values = new Map<string, string>()
  for (const line of lines) {
    const i = line.indexOf(':')
    if (i <= 0 || !/^[!-9;-~]+$/.test(line.slice(0, i))) return
    const name = line.slice(0, i).toLowerCase()
    if (!['content-type', 'content-disposition', 'from', 'to', 'cc', 'subject', 'reply-to'].includes(name))
      continue
    if (values.has(name)) return
    const value = line.slice(i + 1).trim()
    if (/[\x00-\x08\x0a-\x1f\x7f-\xff]/.test(value) || value.includes('=?')) {
      if (!cached || name.startsWith('content-')) return
    }
    values.set(name, value)
  }
  const type = values.get('content-type') ?? 'text/plain'
  if (
    values.has('content-disposition') ||
    (!inlineType.test(type) && !inlineAlternative(data, end + 4, type))
  )
    return
  if (cached) {
    for (const key of ['from', 'to', 'cc', 'subject'] as const) values.set(key, cached[key])
    values.set('reply-to', cached.replyTo)
  }
  if (!values.get('from')) return
  return { headers: [...values].map(([name, value]) => ({ name, value })) }
}

function metadataMail(id: string, p: Preview): Mail {
  return {
    id,
    labelIds: p.labels,
    internalDate: String(Date.parse(p.date!)),
    sizeEstimate: 0,
    payload: {
      headers: [
        { name: 'From', value: p.from },
        { name: 'To', value: p.to },
        { name: 'Cc', value: p.cc },
        { name: 'Subject', value: p.subject },
        { name: 'Reply-To', value: p.replyTo },
      ],
    },
  }
}

// A single Sync response can contain several independently rendered folders.
export function transferBudget(exact = false) {
  return { remaining: downloadLimit, streams: 0, exact }
}
export class Reader {
  private budget: ReturnType<typeof transferBudget>
  private cache = new Map<string, Mail>()
  private getToken: () => Promise<string>
  private draftFields: boolean
  private savePreview?: SavePreview
  private previews?: FindCache
  constructor(
    token: () => Promise<string>,
    draftFields = false,
    savePreview?: SavePreview,
    previews?: FindCache,
    budget = transferBudget(),
  ) {
    this.budget = budget
    this.previews = previews
    this.savePreview = savePreview
    this.draftFields = draftFields
    this.getToken = token
  }
  async full(m: Message) {
    const path = endpoint(m),
      saved = this.cache.get(path)
    if (saved) {
      if (!inView(m.findLabel ?? m.label ?? 'INBOX', saved.labelIds ?? [])) throw new StaleMessage()
      return saved
    }
    if (this.cache.size >= 4) throw new TooLarge()
    const token = await this.getToken()
    let mail: Mail
    try {
      mail = await gmail<Mail>(token, path + '?format=full', undefined, 2 * MiB)
    } catch (e) {
      if (e instanceof GmailNotFound) throw new StaleMessage()
      if (!(e instanceof TooLarge)) throw e
      mail = await gmail<Mail>(token, path + '?format=metadata')
    }
    if (mail.id !== m.remote || !inView(m.findLabel ?? m.label ?? 'INBOX', mail.labelIds ?? []))
      throw new StaleMessage()
    if (this.savePreview && m.label !== 'SEARCH' && m.label !== 'DRAFT')
      this.savePreview(mail.id, summary(mail), mail.historyId)
    this.cache.set(path, mail)
    return mail
  }
  private async headers(m: Message) {
    const token = await this.getToken()
    const cached = await this.previews?.checked(token, m.remote!)
    if (cached?.date && m.label !== 'DRAFT') {
      if (!inView(m.findLabel ?? m.label ?? 'INBOX', cached.labels)) throw new StaleMessage()
      searchScope.getStore()?.hit()
      return metadataMail(m.remote!, cached)
    }
    const mail = await gmail<Mail>(
      token,
      endpoint(m) + '?format=metadata&fields=id,labelIds,internalDate,payload(headers)',
    )
    if (mail.id !== m.remote || !inView(m.findLabel ?? m.label ?? 'INBOX', mail.labelIds ?? []))
      throw new StaleMessage()
    const p = summary(mail)
    if (!p.date) throw new StaleMessage()
    mail.internalDate = String(Date.parse(p.date))
    return mail
  }
  private async mime(m: Message, skipTree = false) {
    const raw = await gmail<Partial<Mail> & { raw?: string }>(
      await this.getToken(),
      endpoint(m) + '?format=raw&fields=id,labelIds,internalDate,sizeEstimate,raw',
      undefined,
      Math.ceil((bufferedMime * 4) / 3) + 8192,
    )
    if (raw.id !== undefined && raw.id !== m.remote) throw new StaleMessage()
    if (raw.labelIds && !inView(m.findLabel ?? m.label ?? 'INBOX', raw.labelIds)) throw new StaleMessage()
    const data = typeof raw.raw === 'string' ? Buffer.from(raw.raw, 'base64url') : undefined
    if (data && data.length > bufferedMime) throw new TooLarge()
    if (!data || !data.length || data.includes(0)) return {}
    if (
      raw.id &&
      raw.labelIds &&
      raw.internalDate &&
      Number.isFinite(new Date(Number(raw.internalDate)).getTime()) &&
      m.label !== 'DRAFT' &&
      (raw.sizeEstimate ?? data.length) <= bufferedMime
    ) {
      const cached = this.previews?.headers(raw.id)
      const payload =
        skipTree && cached?.date ? metadataMail(raw.id, cached).payload : simplePayload(data, cached)
      if (payload)
        return {
          data,
          mail: {
            id: raw.id,
            labelIds: raw.labelIds,
            internalDate: raw.internalDate,
            sizeEstimate: data.length,
            payload,
          },
        }
    }
    return { data }
  }
  // Only an untruncated, ordinary WBXML response can use an unknown
  // length. Gmail's sizeEstimate cannot be used as a multipart offset.
  // Count first when the protocol requires an exact byte length. Gmail
  // message IDs are immutable, and the second pass checks the count.
  private async largeMime(m: Message, opt: Pref, estimate: number) {
    if (this.budget.streams >= 4 || !this.budget.remaining) throw new TooLarge()
    const path = endpoint(m) + '?format=raw'
    const open = async (size?: number) => openField(await this.getToken(), path, 'raw', downloadLimit, size)
    const available = Math.min(this.budget.remaining, opt.limit)
    // A preview only needs enough data to tell whether Mail's limit
    // was exceeded. Stop the Gmail stream as soon as we know.
    if (available <= smallFile) {
      const parts: Buffer[] = []
      let read = 0
      for await (const bytes of await open()) {
        parts.push(bytes.subarray(0, available - read))
        read += bytes.length
        if (read > available) break
      }
      const truncated = read > available
      const count = truncated && opt.allOrNone ? 0 : Math.min(read, available)
      this.budget.remaining -= count
      return B(
        'Body',
        B('Type', 4),
        B('EstimatedDataSize', truncated ? Math.max(estimate, read) : read),
        B('Truncated', truncated ? 1 : 0),
        count ? { ...B('Data'), source: source(Buffer.concat(parts, count)) } : undefined,
      )
    }
    const variable = !this.budget.exact && available === downloadLimit
    let size = estimate
    if (!variable) {
      size = 0
      for await (const bytes of await open()) size += bytes.length
    }
    const truncated = !variable && size > available
    const count = variable ? downloadLimit : truncated && opt.allOrNone ? 0 : Math.min(size, available)
    const data = count ? sliceSource(await open(variable ? undefined : size), 0, count, variable) : undefined
    this.budget.remaining -= count
    if (data) this.budget.streams++
    return B(
      'Body',
      B('Type', 4),
      B('EstimatedDataSize', size),
      B('Truncated', truncated ? 1 : 0),
      data ? { ...B('Data'), source: data } : undefined,
    )
  }
  async content(m: Message, opt: Pref, email: string, isAdd = false, schema?: Tag) {
    const includes = (page: number, name: string) =>
      !schema || schema.children.some((c) => c.page === page && c.name === name)
    const needsBody = includes(17, 'Body')
    const headersOnly = !needsBody && !includes(17, 'Attachments')
    let mail: Mail | undefined,
      data: Buffer | undefined,
      large = false
    // Search opens can skip format=full. Sync additions keep the original
    // size check, draft handling and Sent read-state behavior.
    const rawFirst = needsBody && opt.type === 4 && !isAdd && m.label !== 'DRAFT' && !!searchScope.getStore()
    if (rawFirst) {
      try {
        const mime = await this.mime(m, !includes(17, 'Attachments'))
        mail = mime.mail
        data = mime.data
      } catch (e) {
        if (!(e instanceof TooLarge)) throw e
        large = true
      }
    }
    mail ??= headersOnly ? await this.headers(m) : await this.full(m)
    const p = mail.payload
    const partsInMail = extract(p)
    const subject = header(p, 'subject') || '(No subject)'
    // full() verified the Gmail message ID. Require the labels together
    // on that very message, even when Sent syncs before Inbox. Consume
    // the opportunity once, never on a fetch, retry or sync-key reset.
    if (isAdd && m.newSent) {
      delete m.newSent
      const labels = mail.labelIds ?? []
      if (
        m.label === 'SENT' &&
        m.folder === 'p5' &&
        labels.includes('SENT') &&
        labels.includes('INBOX') &&
        labels.includes('UNREAD') &&
        !labels.includes('DRAFT')
      ) {
        m.sentAsRead = true
        m.read = true
      }
    }
    const parts = partsInMail.files.map((f, i) =>
      B(
        'Attachment',
        B(
          'DisplayName',
          clean(f.filename || 'Attachment')
            .replace(/[\\/\r\n]/g, '_')
            .slice(0, 220),
        ),
        B('FileReference', fileRef(m, i)),
        B('Method', 1),
        B('EstimatedDataSize', f.body?.size || 0),
      ),
    )
    let body: Tag | undefined
    if (needsBody && opt.type === 4 && mail.sizeEstimate <= downloadLimit) {
      try {
        if (!rawFirst && mail.sizeEstimate <= bufferedMime) {
          try {
            data = (await this.mime(m)).data
          } catch (e) {
            if (!(e instanceof TooLarge)) throw e
            large = true
          }
        }
        if (!data && (large || mail.sizeEstimate > bufferedMime)) {
          body = await this.largeMime(m, opt, mail.sizeEstimate)
        }
        if (data) {
          const count = Math.min(data.length, opt.limit, this.budget.remaining)

          const n = count < data.length && opt.allOrNone ? 0 : count
          this.budget.remaining -= n
          body = B(
            'Body',
            B('Type', 4),
            B('EstimatedDataSize', data.length),
            B('Truncated', n < data.length ? 1 : 0),
            n ? { ...B('Data'), source: source(data.subarray(0, n)) } : undefined,
          )
        }
      } catch (e) {
        if (!(e instanceof TooLarge)) throw e
      }
    }
    if (needsBody && !body) {
      const fallback =
        opt.type === 4 ? '\n\nFull MIME is unavailable for this message. Open Gmail for the original.' : ''
      body = bodyData(
        { ...m, body: readableBody(mail, partsInMail, opt.limit) + fallback },
        { ...opt, type: opt.type === 4 ? 1 : opt.type },
      )
    }
    const to = header(p, 'to') || (m.label === 'DRAFT' ? '' : email)
    const cc = header(p, 'cc')
    const replyTo = header(p, 'reply-to')
    const bcc = this.draftFields && m.label === 'DRAFT' ? header(p, 'bcc') : ''
    return [
      E('To', to),
      ...(cc ? [E('Cc', cc)] : []),
      ...(replyTo ? [E('ReplyTo', replyTo)] : []),
      ...(bcc ? [{ ...E('Bcc', bcc), page: 22 }] : []),
      E('From', header(p, 'from')),
      E('Subject', subject),
      E('DateReceived', new Date(Number(mail.internalDate)).toISOString()),
      E('DisplayTo', to),
      E('ThreadTopic', subject),
      E('Importance', 1),
      E('Read', !m.sentAsRead && mail.labelIds?.includes('UNREAD') ? 0 : 1),
      ...(parts.length ? [B('Attachments', ...parts)] : []),
      ...(body ? [body] : []),
      E('MessageClass', 'IPM.Note'),
      E('InternetCPID', 65001),
      flagTag(m.label ? mail.labelIds?.includes('STARRED') : false),
      ...(this.draftFields && m.label === 'DRAFT' ? [email2('IsDraft', 1), ...draftRoot(m, email)] : []),
      E('ContentClass', 'urn:content-classes:message'),
      B('NativeBodyType', partsInMail.html ? 2 : 1),
    ].filter((prop) => includes(prop.page, prop.name))
  }
  async file(m: Message, index: number, ref: string, opt: Tag | undefined, bins?: Source[]) {
    const result = (status: number, props?: Tag) =>
      I('Fetch', I('Status', status), B('FileReference', ref), props)
    const p = extract((await this.full(m)).payload).files[index]
    if (!p?.body) return result(6)
    const { size, attachmentId, data } = p.body
    if (!Number.isSafeInteger(size) || size < 0 || size > this.budget.remaining) return result(11)
    const range = get(opt, 'Range')
    const [start, end] = range ? range.split('-').map(Number) : [0, size - 1]
    if (range && (!/^\d+-\d+$/.test(range) || start > end || start >= size)) return result(8)
    const stop = Math.min(end, size - 1)
    let stream: Source
    if (attachmentId && !/^[\w-]+$/.test(attachmentId)) return result(6)
    const path = endpoint(m) + '/attachments/' + attachmentId
    if (attachmentId && size > smallFile) {
      // Leave connections for Gmail metadata and the next response part.
      if (this.budget.streams >= 4) return result(11)
      const chunks = await openField(await this.getToken(), path, 'data', size, size)
      stream = sliceSource(chunks, start, stop - start + 1)
      this.budget.streams++
    } else {
      const encoded = attachmentId
        ? (
            await gmail<{ data: string }>(
              await this.getToken(),
              path + '?fields=data',
              undefined,
              Math.ceil((smallFile * 4) / 3) + 1024,
            )
          ).data
        : data
      if (typeof encoded !== 'string') return result(6)
      const bytes = Buffer.from(encoded, 'base64url')
      if (bytes.length !== size) return result(6)
      stream = source(bytes.subarray(start, stop + 1))
    }
    this.budget.remaining -= size
    return result(
      1,
      I(
        'Properties',
        B('ContentType', clean(p.mimeType || 'application/octet-stream')),
        range ? I('Range', start + '-' + stop) : undefined,
        range ? I('Total', size) : undefined,
        bins ? I('Part', bins.push(stream)) : { ...I('Data'), source: base64(stream) },
      ),
    )
  }
}
export async function gmailSync(
  n: Tag | undefined,
  s: State,
  c: Client,
  token: () => Promise<string>,
  results?: ReadonlyMap<Tag, number | string>,
  draftFields = false,
  findHit?: (folder: string, id: string) => Message | undefined,
  savePreview?: SavePreview,
  track?: TrackFetch,
  previews?: FindCache,
  budget = transferBudget(),
) {
  const work: { m: Message; opt: Pref; node: Tag; isAdd: boolean }[] = []
  const root = sync(
    n,
    s,
    c,
    (m, opt, isAdd) => {
      const node = A('ApplicationData')
      work.push({ m, opt, node, isAdd })
      return node
    },
    results,
    findHit,
  )
  if (draftFields && results?.size) {
    for (const col of all(sub(root, 'Collections'), 'Collection')) {
      for (const ack of all(sub(col, 'Responses'), 'Add')) {
        if (get(ack, 'Status') !== '1') continue
        const draft = s.messages.find((m) => m.id === get(ack, 'ServerId'))
        if (draft?.draft) ack.children.push(A('ApplicationData', ...draftRoot(draft, s.mailbox!)))
      }
    }
  }
  if (work.length > 4) return A('Sync', A('Status', 13))
  if (work.length > 1) budget.exact = true
  const reader = new Reader(token, draftFields, savePreview, previews, budget)
  for (const job of work) {
    try {
      const render = () => reader.content(job.m, job.opt, s.mailbox!, job.isAdd)
      job.node.children = track && !job.isAdd ? await track(job.m, { pref: job.opt }, render) : await render()
    } catch (e) {
      if (e instanceof GmailNotFound) throw new StaleMessage()
      throw e
    }
  }
  return root
}
export async function gmailItems(
  n: Tag,
  s: State,
  multi: boolean,
  token: () => Promise<string>,
  draftFields = false,
  savePreview?: SavePreview,
  track?: TrackFetch,
  previews?: FindCache,
) {
  const bins: Source[] | undefined = multi ? [] : undefined
  const items: Tag[] = []
  const reader = new Reader(
    token,
    draftFields,
    savePreview,
    previews,
    transferBudget(multi || all(n, 'Fetch').length > 1),
  )
  for (const op of all(n, 'Fetch').slice(0, 12)) {
    const ref = get(op, 'FileReference'),
      opt = sub(op, 'Options'),
      id = get(op, 'ServerId')
    try {
      if (ref) {
        const f = /^g(?:([a-zA-Z0-9]+)\.)?(\d+)-(\d+)$/.exec(ref),
          m =
            f &&
            s.messages.find((x) => (x.label ? x.folder : undefined) === f[1] && x.created === Number(f[2]))
        const render = () => reader.file(m!, Number(f![3]), ref, opt, bins)
        items.push(
          m
            ? track
              ? await track(m, { file: true }, render)
              : await render()
            : I('Fetch', I('Status', 6), B('FileReference', ref)),
        )
      } else {
        const folder = get(op, 'CollectionId'),
          long = get(op, 'LongId'),
          m = s.messages.find((x) =>
            long
              ? x.id === long && x.label === 'SEARCH' && (!folder || !x.findFolder || folder === x.findFolder)
              : x.id === id && (x.findFolder ?? x.folder) === folder,
          )
        const schema = sub(opt, 'Schema')
        const pref = prefs(opt)
        const render = () => reader.content(m!, pref, s.mailbox!, false, schema)
        const shape = {
          pref,
          schema: !!schema,
          headers:
            !!schema &&
            !schema.children.some((c) => c.page === 17 && ['Body', 'Attachments'].includes(c.name)),
          limited: all(opt, 'BodyPreference').some((p) => !!sub(p, 'TruncationSize')),
        }
        const props = m
          ? I('Properties', ...(track ? await track(m, shape, render) : await render()))
          : undefined
        items.push(
          I(
            'Fetch',
            I('Status', m ? 1 : 6),
            ...(long ? [{ ...A('LongId', long), page: 15 }] : [A('CollectionId', folder), A('ServerId', id)]),
            m ? A('Class', 'Email') : undefined,
            props,
          ),
        )
      }
    } catch (e) {
      const missing = e instanceof StaleMessage || e instanceof GmailNotFound
      if (!missing && !(e instanceof TooLarge)) throw e
      items.push(I('Fetch', I('Status', missing ? 6 : 11), ref ? B('FileReference', ref) : A('ServerId', id)))
    }
  }
  return {
    completed: items.filter((item) => get(item, 'Status') === '1').length,
    total: items.length,
    data: wire(I('ItemOperations', I('Status', 1), I('Response', ...items)), bins),
    type: multi ? multipart : wbxml,
  }
}
