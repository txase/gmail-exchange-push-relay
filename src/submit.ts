import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { get, sub, all, page, type Tag } from './codec.ts'
import { ConnectionFailure, gmail, GmailHttpError, GmailNotFound } from './google.ts'
import { hash } from './credentials.ts'
import { valid } from './folders.ts'
import { planMatch, type Matching } from './draft-match.ts'
import type { Message } from './mail.ts'
export const C = page(21)
const max = 6 * 1024 * 1024
type Header = { name: string; line: string; value: string }
type Mime = { headers: Header[]; body: Buffer }
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Unsupported outgoing message')
}
// iPhone MIME can use LF for the outer headers but CRLF within a part.
// Normalize only the first header block. Leave the body byte-for-byte intact.
function boundary(raw: Buffer) {
  const crlf = raw.indexOf('\r\n\r\n')
  const lf = raw.indexOf('\n\n')
  const unix = lf !== -1 && (crlf === -1 || lf < crlf)
  return { unix, end: unix ? lf : crlf }
}
function split(raw: Buffer): Mime {
  const { end, unix } = boundary(raw)
  check(end > 0 && end <= 65536 && raw.length <= max && !raw.includes(0))
  let top = raw.toString('utf8', 0, end)
  if (unix) {
    check(!top.includes('\r'))
    top = top.replace(/\n/g, '\r\n')
  }
  check(!top.includes('\ufffd') && !/[\r\n]/.test(top.replace(/\r\n/g, '')))
  return { headers: parseHeaders(top), body: raw.subarray(end + (unix ? 2 : 4)) }
}
function parseHeaders(top: string) {
  return top.split(/\r\n(?![ \t])/).map((line) => {
    const m = /^([!-9;-~]+):([\s\S]*)$/.exec(line)
    check(m && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(line))
    return { name: m[1].toLowerCase(), line, value: m[2].replace(/\r\n[ \t]+/g, ' ').trim() }
  })
}
function assemble(lines: string[], body: Buffer) {
  const out = Buffer.concat([Buffer.from(lines.join('\r\n') + '\r\n\r\n'), body])
  check(out.length <= max)
  return out
}
function own(value: string, email: string) {
  const simple = value.match(/^(?:[^<>,;:]*|"[^"]*")<([^<>,;:\s]+)>$/)
  return (simple?.[1] ?? value).toLowerCase() === email.toLowerCase()
}
// Only fixed descriptions may be shown in activity or the owner panel.
export class SendFailure extends Error {
  constructor(
    reason:
      | 'Unsupported outgoing message'
      | 'Sender does not match the connected Gmail account'
      | 'Missing recipient'
      | 'Blocked before Gmail · Cc present'
      | 'Blocked before Gmail · Bcc present'
      | 'Blocked before Gmail · Cc and Bcc present'
      | 'Blocked before Gmail · multiple To fields'
      | 'Blocked before Gmail · could not verify To as the connected address'
      | 'Blocked before Gmail · changed content for a previous request ID'
      | 'Previous attempt blocked or unconfirmed · check Gmail Sent'
      | 'Gmail authorization unavailable before sending'
      | 'Could not prepare the reply or forward'
      | 'Gmail rate limited the submission'
      | `Gmail rejected the submission · HTTP ${number}`,
  ) {
    super(reason)
  }
}

function prepareSend(raw: Buffer, email: string, self: boolean) {
  const m = split(raw)
  const from = m.headers.filter((h) => h.name === 'from')
  if (from.length > 1 || (from.length && !matchesMailbox(from[0].value, email)))
    throw new SendFailure('Sender does not match the connected Gmail account')
  check(
    !m.headers.some((h) => h.name.startsWith('resent-') || h.name === 'sender' || h.name === 'return-path'),
  )
  const recipients = m.headers.filter((h) => ['to', 'cc', 'bcc'].includes(h.name) && h.value)
  if (!recipients.length) throw new SendFailure('Missing recipient')
  if (self) {
    const cc = recipients.some((h) => h.name === 'cc')
    const bcc = recipients.some((h) => h.name === 'bcc')
    if (cc && bcc) throw new SendFailure('Blocked before Gmail · Cc and Bcc present')
    if (cc) throw new SendFailure('Blocked before Gmail · Cc present')
    if (bcc) throw new SendFailure('Blocked before Gmail · Bcc present')
    if (recipients.length !== 1) throw new SendFailure('Blocked before Gmail · multiple To fields')
    if (!matchesMailbox(recipients[0].value, email))
      throw new SendFailure('Blocked before Gmail · could not verify To as the connected address')
  }
  const kept = m.headers.filter((h) => h.name !== 'from' && (!self || !['to', 'cc', 'bcc'].includes(h.name)))
  return assemble(['From: ' + email, ...(self ? ['To: ' + email] : []), ...kept.map((h) => h.line)], m.body)
}
function bytes(n: Tag) {
  check(!n.children.length && !(n.opaque && n.value))
  return n.opaque ?? Buffer.from(n.value)
}
function digest(raw: Buffer) {
  return createHash('sha256').update(raw).digest('hex')
}
function b64Lines(raw: Buffer) {
  return raw.toString('base64').replace(/.{1,76}/g, '$&\r\n')
}
function wrap(m: Mime, extra: string) {
  const boundary = 'relay-' + crypto.randomUUID()
  const content = m.headers.filter((h) => h.name.startsWith('content-')).map((h) => h.line)
  const top = m.headers
    .filter((h) => !h.name.startsWith('content-') && h.name !== 'mime-version')
    .map((h) => h.line)
  const body = Buffer.concat([
    Buffer.from(
      '--' +
        boundary +
        '\r\n' +
        (content.join('\r\n') || 'Content-Type: text/plain; charset=utf-8') +
        '\r\n\r\n',
    ),
    m.body,
    Buffer.from('\r\n--' + boundary + '\r\n' + extra + '\r\n--' + boundary + '--\r\n'),
  ])
  return assemble(
    [...top, 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="' + boundary + '"'],
    body,
  )
}
async function smart(token: string, cmd: Tag, original: Message, raw: Buffer) {
  check(original.remote && valid(original.remote))
  const path = 'messages/' + original.remote
  const replace = !!sub(cmd, 'ReplaceMime') && get(cmd, 'ReplaceMime') !== '0'
  if (cmd.name === 'SmartForward') {
    if (replace) return { raw }
    const source = await gmail<{ raw: string }>(
      token,
      path + '?format=raw&fields=raw',
      undefined,
      8 * 1024 * 1024 + 2048,
    )
    // A forwarded copy must not leak Bcc or private transport headers.
    const originalMime = split(Buffer.from(source.raw, 'base64url'))
    const eml = assemble(
      originalMime.headers
        .filter(
          (h) =>
            ['from', 'to', 'cc', 'date', 'subject', 'message-id', 'mime-version'].includes(h.name) ||
            h.name.startsWith('content-'),
        )
        .map((h) => h.line),
      originalMime.body,
    )
    check(eml.length > 0 && eml.length <= max)
    return {
      raw: wrap(
        split(raw),
        'Content-Type: application/octet-stream; name="forwarded.eml"\r\nContent-Disposition: attachment; filename="forwarded.eml"\r\nContent-Transfer-Encoding: base64\r\n\r\n' +
          b64Lines(eml),
      ),
    }
  }
  const meta = await gmail<{
    threadId: string
    snippet?: string
    payload?: { headers?: { name: string; value: string }[] }
  }>(
    token,
    path +
      '?format=metadata&metadataHeaders=Message-ID&metadataHeaders=References&fields=threadId,snippet,payload(headers)',
  )
  check(valid(meta.threadId))
  const m = split(raw)
  const header = (name: string) =>
    meta.payload?.headers?.find((x) => x.name.toLowerCase() === name)?.value ?? ''
  const msg = header('message-id').match(/<[^<>\s]{1,400}>/)?.[0]
  if (msg) {
    const refs = header('references').match(/<[^<>\s]{1,400}>/g) ?? []
    const chain = [...refs, msg].join(' ').slice(-900)
    m.headers = m.headers.filter((h) => !['in-reply-to', 'references'].includes(h.name))
    m.headers.push(
      { name: 'in-reply-to', value: msg, line: 'In-Reply-To: ' + msg },
      { name: 'references', value: chain, line: 'References: ' + chain },
    )
  }
  return {
    threadId: meta.threadId,
    raw:
      replace || !meta.snippet
        ? assemble(
            m.headers.map((h) => h.line),
            m.body,
          )
        : wrap(
            m,
            'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n' +
              b64Lines(Buffer.from('> ' + meta.snippet)),
          ),
  }
}
type Receipt = {
  at: number
  fingerprint: string
  done?: true
  message?: string
  draft?: string
  addKey?: number
}
export type Outbox = {
  store: DurableObjectStorage
  active: () => boolean
  email: string
  token: () => Promise<string>
  device: string
}
// Mail can retry an Outbox item after its permissions change. Remember
// rejected IDs as well, without replacing any in-flight or successful send.
export function blockSubmission(ctx: Outbox, n: Tag) {
  const id = get(n, 'ClientId')
  if (!id || id.length > 128 || !ctx.active()) return
  const name = receiptName(ctx, 'send:' + id)
  const previous = ctx.store.kv.get<Receipt>(name)
  if (!previous) ctx.store.kv.put(name, { at: Date.now(), fingerprint: 'blocked' })
  return previous?.done === true
}
function receiptName(ctx: Outbox, key: string) {
  return 'out:' + hash(ctx.device + ':' + key)
}
// Retain exact replies after the phone recycles a Drafts Add ClientId.
// The history namespace cannot collide with client-chosen IDs or sends.
function archivedName(ctx: Outbox, key: string, fingerprint: string) {
  return receiptName(ctx, 'saved-add:' + JSON.stringify([key, fingerprint]))
}
// Persist the reservation before network I/O. Never automatically retry an
// ambiguous result. SendMail and draft Change never allow ID reuse.
async function once(
  ctx: Outbox,
  key: string,
  fingerprint: string,
  run: () => Promise<Partial<Receipt>>,
  addKey?: number,
) {
  const kv = ctx.store.kv
  const name = receiptName(ctx, key)
  const previous = kv.get<Receipt>(name)
  if (previous) {
    if (!key.startsWith('draft:')) {
      if (!previous.done) throw new SendFailure('Previous attempt blocked or unconfirmed · check Gmail Sent')
      if (previous.fingerprint !== fingerprint)
        throw new SendFailure('Blocked before Gmail · changed content for a previous request ID')
      return previous
    }
    if (!previous.done) throw new DraftFailure('Previous save unconfirmed · check Gmail', 110)
    if (previous.fingerprint === fingerprint) return previous
    if (!canReuse(previous, addKey)) throw new DraftFailure('Draft ID reused with different content', 7)
    kv.put(archivedName(ctx, key, previous.fingerprint), previous)
  }
  const at = Date.now()
  for (const [k, r] of kv.list<Receipt>({ prefix: 'out:', limit: 256 }))
    if (at - r.at > 30 * 86400000) kv.delete(k)
  const pending = { at, fingerprint, ...(addKey !== undefined && { addKey }) }
  kv.put(name, pending)
  await ctx.store.sync()
  check(ctx.active())
  let data
  try {
    data = await run()
  } catch (e) {
    // Only a failed pre-write check or a definite rate-limit rejection
    // can unlock a draft retry. Never unlock an uncertain write or send.
    if (key.startsWith('draft:') && e instanceof DraftFailure && e.status === 111 && ctx.active()) {
      if (previous) kv.put(name, previous)
      else kv.delete(name)
    }
    throw e
  }
  const result: Receipt = { ...pending, ...data, done: true }
  if (ctx.active()) kv.put(name, result)
  return result
}
export async function submit(ctx: Outbox, n: Tag, source: Message | undefined, self: boolean) {
  const id = get(n, 'ClientId')
  let input: Buffer
  try {
    const mime = sub(n, 'MIME')
    check(
      n.page === 21 &&
        ['SendMail', 'SmartReply', 'SmartForward'].includes(n.name) &&
        id &&
        id.length <= 128 &&
        all(n, 'ClientId').length === 1 &&
        all(n, 'MIME').length === 1 &&
        mime?.page === 21,
    )
    check(!sub(n, 'AccountId') || (all(n, 'AccountId').length === 1 && get(n, 'AccountId') === '1'))
    check(!sub(n, 'Forwardees'))
    input = prepareSend(bytes(mime), ctx.email, self)
  } catch (e) {
    if (e instanceof SendFailure) throw e
    throw new SendFailure('Unsupported outgoing message')
  }
  let token
  try {
    token = await ctx.token()
  } catch {
    throw new SendFailure('Gmail authorization unavailable before sending')
  }
  let replayed = true
  await once(ctx, 'send:' + id, digest(input), async () => {
    replayed = false
    let payload
    try {
      payload = n.name === 'SendMail' ? { raw: input } : await smart(token, n, source!, input)
    } catch {
      throw new SendFailure('Could not prepare the reply or forward')
    }
    check(ctx.active())
    try {
      const result = await gmail<{ id: string }>(token, 'messages/send?fields=id', {
        ...payload,
        raw: payload.raw.toString('base64url'),
      })
      check(valid(result.id))
    } catch (e) {
      if (e instanceof ConnectionFailure && e.status === 429)
        throw new SendFailure('Gmail rate limited the submission')
      if (e instanceof GmailHttpError && e.status >= 400 && e.status < 500 && e.status !== 408)
        throw new SendFailure(`Gmail rejected the submission · HTTP ${e.status}`)
      throw e
    }
    return {}
  })
  return { replayed }
}
// Only fixed outcomes and numeric HTTP statuses may reach the dashboard.
export type DraftProblem =
  | 'Invalid draft command'
  | 'Sync key mismatch'
  | 'Send or delete blocked'
  | 'Missing or invalid draft body'
  | 'Truncated draft blocked'
  | 'Unsupported draft body type'
  | 'Separate draft attachments unsupported'
  | 'Mixed MIME data'
  | 'Empty MIME data'
  | 'Draft exceeds 6 MiB'
  | 'No MIME headers'
  | 'NUL byte in draft MIME'
  | 'Missing MIME header separator'
  | 'MIME headers exceed 64 KiB'
  | 'Invalid MIME header encoding'
  | 'Mixed MIME line endings'
  | 'Malformed MIME header'
  | 'Incomplete wrapped MIME'
  | 'Multiple draft sender headers'
  | 'From does not match the connected Gmail address'
  | 'Sender does not match the connected Gmail address'
  | 'Draft contains mail routing headers'
  | 'Invalid draft headers or size'
  | 'Partial edit blocked'
  | 'Stale draft'
  | 'Draft ID reused with different content'
  | 'Previous save unconfirmed · check Gmail'
  | 'Save unconfirmed · check Gmail'
  | 'Gmail authorization unavailable before save'
  | 'Draft lookup failed before write'
  | 'Gmail rate limited save · retry later'
  | `Gmail rejected save · HTTP ${number}`

export class DraftFailure extends Error {
  readonly reason: DraftProblem
  readonly status: 6 | 7 | 110 | 111
  constructor(reason: DraftProblem, status: 6 | 7 | 110 | 111 = 6) {
    super(reason)
    this.reason = reason
    this.status = status
  }
}

// Drafts arrive in AirSyncBase:Data. Keep their compatibility handling
// separate from SendMail, SmartReply and SmartForward.
export type DraftAdjustment = 'LF headers' | 'empty From' | 'matching Sender' | 'base64 wrapper' | 'UTF-8 BOM'

// Some address formatters quote display names containing commas and
// insert whitespace before the angle address. Only compare one mailbox.
function matchesMailbox(value: string, email: string) {
  const quoted = /^"(?:[^"\\]|\\.)*"[ \t]*<([^<>,;:\s]+)>$/.exec(value)
  return own(quoted?.[1] ?? value, email)
}

export type DraftMarkers = { message?: string; apple?: string }
type DraftInfo = {
  notes: DraftAdjustment[]
  markers: DraftMarkers
  device: string
  matching?: { scope?: string; issue?: string }
}
export type DraftEdit = {
  target: Message
  markers: DraftMarkers
  until: number
}

function inlineOnly(headers: Header[]) {
  const disposition = headers.filter((h) => h.name === 'content-disposition')
  return !disposition.length || (disposition.length === 1 && /^inline$/i.test(disposition[0].value))
}
function simpleText(type: string) {
  const [media, ...params] = type.split(';')
  return (
    /^text\/(plain|html)$/i.test(media.trim()) &&
    params.every((p) => /^(?:charset|format|delsp)\s*=\s*(?:"[\w.-]+"|[\w.-]+)$/i.test(p.trim()))
  )
}
// A text-only draft can contain plain and HTML versions. Recognize just
// this bounded shape, leaving the original MIME bytes intact. No mixed,
// nested, named, extra or non-text parts can qualify for replacement.
function textAlternatives(type: string, body: Buffer) {
  if (body.length > 32768) return false
  const match =
    /^multipart\/alternative\s*;\s*boundary=(?:"([a-z0-9._=-]{1,70})"|([a-z0-9._-]{1,70}))$/i.exec(type)
  if (!match) return false
  const parts = body
    .toString('latin1')
    .replaceAll('\r\n', '\n')
    .split('--' + (match[1] ?? match[2]))
  if (parts.length !== 4 || parts[0].trim() || parts[3].trimEnd() !== '--') return false
  return ['plain', 'html'].every((subtype, i) => {
    const part = parts[i + 1]
    const end = part.indexOf('\n\n')
    if (!part.startsWith('\n') || !part.endsWith('\n') || end < 2 || end > 2048 || !part.slice(end).trim())
      return false
    try {
      const fields = parseHeaders(part.slice(1, end).replaceAll('\n', '\r\n'))
      const types = fields.filter((h) => h.name === 'content-type')
      return (
        types.length === 1 &&
        simpleText(types[0].value) &&
        types[0].value.toLowerCase().startsWith('text/' + subtype) &&
        inlineOnly(fields) &&
        fields.every((h) =>
          ['content-type', 'content-transfer-encoding', 'content-disposition'].includes(h.name),
        )
      )
    } catch {
      return false
    }
  })
}

function bodyIssue(headers: Header[], body: Buffer) {
  if (!inlineOnly(headers)) return 'Attachment or ambiguous disposition'
  const types = headers.filter((h) => h.name === 'content-type')
  if (types.length > 1) return 'Multiple MIME content types'
  const type = types[0]?.value ?? 'text/plain'
  if (simpleText(type)) return undefined
  if (/^multipart\/alternative\b/i.test(type))
    return textAlternatives(type, body) ? undefined : 'Could not verify both text formats'
  if (/^multipart\//i.test(type)) return 'Mail supplied a multipart draft'
  return 'Expected a plain text or HTML body without attachments'
}

// The Apple identifier selects the binding. The other fields can only
// veto a replacement. Require an exact, unchanged envelope on both saves.
function matchScope(headers: Header[], info: DraftInfo, body: Buffer) {
  const fields = ['subject', 'to', 'cc', 'bcc', 'reply-to']
  const values: string[] = []
  for (const name of fields) {
    const matches = headers.filter((h) => h.name === name)
    if (matches.length > 1) return { issue: 'Repeated subject or recipient field' }
    values.push(matches[0]?.value ?? '')
  }
  if (!values[0]) return { issue: 'Missing subject' }
  if (headers.some((h) => ['in-reply-to', 'references'].includes(h.name))) return { issue: 'Reply draft' }
  const uuid = headers.find((h) => h.name === 'x-universally-unique-identifier')?.value
  if (
    !info.markers.apple ||
    !uuid ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(uuid) ||
    /^[-0]+$/.test(uuid)
  )
    return { issue: 'Missing or invalid Apple UUID' }
  if (!info.markers.message) return { issue: 'Missing or ambiguous Message-ID' }
  if (!body.length || body.length > 32768 || !body.toString('latin1').trim())
    return { issue: 'Empty body or over 32 KiB' }
  const issue = bodyIssue(headers, body)
  if (issue) return { issue }
  return { scope: hash(JSON.stringify([info.device, info.markers.apple, ...values])) }
}

function mimeDraft(data: Tag, email: string, info: DraftInfo) {
  const { notes } = info
  if (data.children.length || (data.opaque && data.value)) throw new DraftFailure('Mixed MIME data')
  let raw = bytes(data)
  if (!raw.length) throw new DraftFailure('Empty MIME data')
  if (raw.length > max) throw new DraftFailure('Draft exceeds 6 MiB')

  // A complete message must have a header colon. Only unwrap a single,
  // canonical base64 envelope. Ordinary MIME transfer encodings, binary
  // attachment data and nested headers are never rewritten.
  if (!raw.includes(58)) {
    const encoded = raw.toString('latin1').replace(/\r?\n/g, '')
    const decoded = Buffer.from(encoded, 'base64')
    if (!encoded || decoded.toString('base64') !== encoded) throw new DraftFailure('No MIME headers')
    raw = decoded
    notes.push('base64 wrapper')
  }
  if (raw.includes(0)) throw new DraftFailure('NUL byte in draft MIME')
  const { end, unix } = boundary(raw)
  if (end < 1) throw new DraftFailure('Missing MIME header separator')
  if (end > 65536) throw new DraftFailure('MIME headers exceed 64 KiB')
  let top = raw.toString('utf8', 0, end)
  if (top.startsWith('\ufeff')) {
    top = top.slice(1)
    notes.push('UTF-8 BOM')
  }
  if (top.includes('\ufffd')) throw new DraftFailure('Invalid MIME header encoding')
  if (unix) {
    if (top.includes('\r')) throw new DraftFailure('Mixed MIME line endings')
    top = top.replace(/\n/g, '\r\n')
    notes.push('LF headers')
  } else if (/[\r\n]/.test(top.replace(/\r\n/g, ''))) throw new DraftFailure('Mixed MIME line endings')
  let headers
  try {
    headers = parseHeaders(top)
  } catch {
    throw new DraftFailure('Malformed MIME header')
  }
  if (
    notes.includes('base64 wrapper') &&
    !headers.some((h) => h.name === 'mime-version' || h.name === 'content-type')
  )
    throw new DraftFailure('Incomplete wrapped MIME')
  const from = headers.filter((h) => h.name === 'from')
  const sender = headers.filter((h) => h.name === 'sender')
  if (from.length > 1 || sender.length > 1) throw new DraftFailure('Multiple draft sender headers')
  if (from.length) {
    if (!from[0].value) notes.push('empty From')
    else if (!matchesMailbox(from[0].value, email))
      throw new DraftFailure('From does not match the connected Gmail address')
  }
  if (sender.length) {
    if (!matchesMailbox(sender[0].value, email))
      throw new DraftFailure('Sender does not match the connected Gmail address')
    notes.push('matching Sender')
  }
  if (headers.some((h) => h.name.startsWith('resent-') || h.name === 'return-path'))
    throw new DraftFailure('Draft contains mail routing headers')
  // Require exact, unique client identifiers scoped to the paired phone.
  const marker = (name: string) => {
    const field = headers.filter((h) => h.name === name)
    if (field.length !== 1 || !field[0].value || field[0].value.length > 512) return
    return hash(JSON.stringify(['draft-marker', info.device, name, field[0].value]))
  }
  info.markers.message = marker('message-id')
  info.markers.apple = marker('x-universally-unique-identifier')
  const kept = headers.filter((h) => h.name !== 'from' && h.name !== 'sender')
  const body = raw.subarray(end + (unix ? 2 : 4))
  if (info.matching) info.matching = matchScope(headers, info, body)
  try {
    return assemble(['From: ' + email, ...kept.map((h) => h.line)], body)
  } catch {
    throw new DraftFailure('Draft exceeds 6 MiB')
  }
}

function draftMime(app: Tag, email: string, existing: boolean, info: DraftInfo) {
  const body = sub(app, 'Body'),
    data = sub(body, 'Data')
  if (
    !body ||
    body.page !== 17 ||
    all(app, 'Body').length !== 1 ||
    !data ||
    data.page !== 17 ||
    all(body, 'Data').length !== 1 ||
    all(body, 'Type').length !== 1
  )
    throw new DraftFailure('Missing or invalid draft body')
  if (all(body, 'Truncated').some((t) => t.value !== '0')) throw new DraftFailure('Truncated draft blocked')

  // Some clients serialize an empty Attachments collection even for a
  // text-only draft. Never silently drop a separate attachment operation.
  const fields = all(app, 'Attachments')
  if (
    sub(app, 'Attachment') ||
    fields.length > 1 ||
    fields.some((a) => a.page !== 17 || a.children.length || a.opaque || a.value || a.source)
  )
    throw new DraftFailure('Separate draft attachments unsupported')
  const type = get(body, 'Type')
  if (type === '4') return mimeDraft(data, email, info)
  // A body fragment cannot safely replace a draft with attachments.
  if (existing) throw new DraftFailure('Partial edit blocked')
  if (type !== '1' && type !== '2') throw new DraftFailure('Unsupported draft body type')
  try {
    return textDraft(app, email, type, data)
  } catch {
    throw new DraftFailure('Invalid draft headers or size')
  }
}

function textDraft(app: Tag, email: string, type: string, data: Tag) {
  const header = ['From: ' + email]
  for (const name of ['To', 'Cc', 'Bcc', 'Subject']) {
    check(all(app, name).length <= 1)
    const value = get(app, name)
    check(!/[\r\n\0]/.test(value))
    if (value)
      header.push(
        name +
          ': ' +
          (name === 'Subject' ? '=?UTF-8?B?' + Buffer.from(value).toString('base64') + '?=' : value),
      )
  }
  header.push(
    'MIME-Version: 1.0',
    'Content-Type: ' + (type === '2' ? 'text/html' : 'text/plain') + '; charset=utf-8',
    'Content-Transfer-Encoding: base64',
  )
  return assemble(header, Buffer.from(b64Lines(bytes(data))))
}
// A ClientId identifies an Add request, not a permanent draft. Older
// receipts lack a key. Only a current, established folder cursor can
// supersede a confirmed save. An unknown outcome always stays locked.
function canReuse(receipt: Receipt, addKey?: number) {
  return !!(
    receipt.done &&
    receipt.draft &&
    receipt.message &&
    addKey !== undefined &&
    Number.isSafeInteger(addKey) &&
    addKey > (receipt.addKey ?? 1)
  )
}
export async function saveDraft(
  ctx: Outbox,
  op: Tag,
  prior?: Message,
  replayOnly = false,
  syncKey?: number,
  matching?: Matching,
) {
  const app = sub(op, 'ApplicationData')
  const id = prior ? prior.id + '-' + prior.remote : get(op, 'ClientId')
  if (
    !app ||
    app.page !== 0 ||
    all(op, 'ApplicationData').length !== 1 ||
    !id ||
    id.length > 128 ||
    (prior
      ? op.name !== 'Change'
      : op.name !== 'Add' || all(op, 'ClientId').length !== 1 || sub(op, 'ServerId'))
  )
    throw new DraftFailure('Invalid draft command')
  if (sub(op, 'Send') || sub(app, 'Send') || sub(op, 'Delete') || sub(app, 'Delete'))
    throw new DraftFailure('Send or delete blocked')
  const info: DraftInfo = {
    notes: [],
    markers: {},
    device: ctx.device,
    matching: matching && !prior ? { issue: 'Mail did not supply a complete MIME draft' } : undefined,
  }
  const raw = draftMime(app, ctx.email, !!prior, info)
  const fingerprint = digest(raw)
  const key = 'draft:' + id
  const addKey = prior || replayOnly ? undefined : syncKey
  const kv = ctx.store.kv
  const name = receiptName(ctx, key)
  const latest = kv.get<Receipt>(name)
  if (latest && !latest.done) throw new DraftFailure('Previous save unconfirmed · check Gmail', 110)
  const match =
    latest?.fingerprint === fingerprint
      ? latest
      : !prior
        ? kv.get<Receipt>(archivedName(ctx, key, fingerprint))
        : undefined
  if (match?.done && match.fingerprint === fingerprint && match.message && match.draft) {
    // A repeat using the current cursor also occupies that request ID
    // for this cursor. Do not advance the guard on a stale-key replay.
    if (latest && canReuse(latest, addKey)) kv.put(name, { ...latest, addKey })
    return {
      ...match,
      notes: info.notes,
      markers: info.markers,
      replayed: true,
      replacement: undefined,
      edit: undefined,
      tracking: undefined,
      editNote: 'Mail repeated a previous save',
    }
  }
  if (replayOnly) throw new DraftFailure('Sync key mismatch', 7)
  if (latest && !canReuse(latest, addKey)) throw new DraftFailure('Draft ID reused with different content', 7)
  let token
  try {
    token = await ctx.token()
  } catch {
    throw new DraftFailure('Gmail authorization unavailable before save', 111)
  }
  const tracking =
    matching && info.matching
      ? planMatch(
          {
            ...matching,
            issue:
              matching.issue ??
              info.matching.issue ??
              (addKey === undefined ? 'Drafts sync still pending' : undefined),
          },
          info.markers,
          info.matching.scope,
        )
      : undefined
  const edit = tracking?.edit
  const replacement = edit?.target
  const target = prior ?? replacement
  const createOrUpdate = async () => {
    let path = 'drafts'
    if (target) {
      if (!target.draft || !valid(target.draft) || !target.remote) throw new DraftFailure('Stale draft', 7)
      path += '/' + target.draft
      let current
      try {
        current = await gmail<{ message: { id: string } }>(token, path + '?format=minimal&fields=message(id)')
      } catch (e) {
        if (e instanceof GmailNotFound) throw new DraftFailure('Stale draft', 7)
        throw new DraftFailure('Draft lookup failed before write', 111)
      }
      if (current.message?.id !== target.remote || (edit && Date.now() >= edit.until))
        throw new DraftFailure('Stale draft', 7)
    }
    check(ctx.active())
    try {
      const result = await gmail<{ id: string; message: { id: string } }>(
        token,
        path + '?fields=id,message(id)',
        { message: { raw: raw.toString('base64url') } },
        1024 * 1024,
        target ? 'PUT' : undefined,
      )
      check(valid(result.id) && valid(result.message?.id))
      if (target) check(result.id === target.draft && result.message.id !== target.remote)
      return { message: result.message.id, draft: result.id }
    } catch (e) {
      if (e instanceof ConnectionFailure && e.status === 429)
        throw new DraftFailure('Gmail rate limited save · retry later', 111)
      if (e instanceof GmailNotFound) throw new DraftFailure('Stale draft', 7)
      if (e instanceof GmailHttpError && e.status >= 400 && e.status < 500 && e.status !== 408)
        throw new DraftFailure(`Gmail rejected save · HTTP ${e.status}`, 110)
      // The provider may have committed before a timeout or a 5xx.
      throw new DraftFailure('Save unconfirmed · check Gmail', 110)
    }
  }
  const receipt = await once(ctx, key, fingerprint, createOrUpdate, addKey)
  return {
    ...receipt,
    notes: info.notes,
    markers: info.markers,
    replayed: false,
    reused: !!latest,
    replacement,
    tracking,
    edit,
    editNote: prior ? 'Mail updated an existing draft' : tracking?.note,
  }
}
