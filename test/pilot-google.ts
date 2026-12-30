import { Buffer } from 'node:buffer'
const items = new Map<string, string[]>([
  ['recent', ['INBOX', 'UNREAD', 'Label_1', 'Label_2']],
  ['second', ['INBOX']],
  ['old', ['Label_1']],
  ['unlabelled', []],
  ['junk', ['SPAM']],
  ['gone', ['TRASH']],
  ['yesterday', ['SENT']],
  ['draft-old', ['DRAFT']],
])
const changes: string[] = []
const sent: { raw: string; threadId?: string }[] = []
const drafts = new Map([['d1', 'draft-old']])
const json = (v: unknown) => Response.json(v)
let enabled = false
let failAfterSend = false
let draftStatus = 0
let draftLag = false
let oldRevision = false
let previousDraft: string | undefined
let draftAttempts = 0
let newDraftReads = 0
export function testing() {
  return enabled
}
export function local(path: string) {
  if (path === '/__trialStart') enabled = true
  else if (path === '/__trialFail') failAfterSend = true
  else if (path === '/__trialDraftLag') draftLag = true
  else if (path === '/__trialOldRevision') oldRevision = true
  else if (path === '/__trialDraftWebSave') {
    // A Gmail web save changes the message while keeping its draft ID.
    const [id, previous] = [...drafts].at(-1)!
    items.delete(previous)
    items.set('private-web-revision', ['DRAFT'])
    drafts.set(id, 'private-web-revision')
  } else if (/^\/__trialDraft(403|429|503)$/.test(path)) draftStatus = Number(path.slice(-3))
  else if (path === '/__trialNew') items.set('arrival', ['INBOX', 'UNREAD'])
  else if (path === '/__pagePush') {
    const previous = [...items]
    items.clear()
    items.set('fresh', ['INBOX', 'UNREAD'])
    for (const [k, v] of previous) items.set(k, v)
  } else if (path === '/__trialExpand') {
    for (let i = 0; i < 110; i++) items.set('more-' + i, ['INBOX'])
  } else if (path === '/__trialStats')
    return json({
      changes,
      sent,
      draftAttempts,
      newDraftReads,
      items: Object.fromEntries(items),
      drafts: Object.fromEntries(drafts),
    })
  else return
  return json({})
}
function date(id: string) {
  return Date.now() - (id.startsWith('more-') ? 1 + Number(id.slice(5)) : 0) * 3600000
}
export async function fakeGmail(path: string, req: Request, url: URL) {
  const q = url.searchParams
  const msg = (id: string) => ({ id, labelIds: items.get(id)?.length ? items.get(id) : undefined })
  if (path === 'labels')
    return json({
      labels: [
        { id: 'Label_1', name: 'Projects', type: 'user' },
        { id: 'Label_2', name: 'Projects/Receipts', type: 'user' },
        { id: 'Label_3', name: 'Home/Trips', type: 'user' },
        { id: 'INBOX', type: 'system', name: 'INBOX' },
      ],
    })
  if (path === 'history')
    return json({ historyId: '600', history: [{ id: '599', messagesAdded: [{ message: msg('arrival') }] }] })
  if (path === 'messages' && req.method === 'GET') {
    const labels = q.getAll('labelIds')
    if (q.get('q') === '"overquota"')
      return Response.json(
        { error: { message: 'private failure', errors: [{ reason: 'userRateLimitExceeded' }] } },
        { status: 403 },
      )
    if (q.get('q')?.endsWith(' has:attachment'))
      return json({ messages: [{ id: 'ancient' }], resultSizeEstimate: 1 })
    // This message was never returned in any sync window.
    if (['"lighthouse"', 'subject:"lighthouse"'].includes(q.get('q') ?? '') && labels.join() === 'INBOX')
      return json({ messages: [{ id: 'ancient' }], resultSizeEstimate: 1 })
    if (q.get('q') === '"voidresult"') return json({ resultSizeEstimate: 0 })
    if (q.get('q') === '"vanished"')
      return json({
        messages: [{ id: 'missing' }, { id: 'old' }, { id: 'ancient' }, { id: 'recent' }],
        resultSizeEstimate: 4,
      })
    let list = [...items].filter(
      ([, l]) =>
        labels.every((x) => l.includes(x)) &&
        (q.get('includeSpamTrash') === 'true' || !l.some((x) => ['SPAM', 'TRASH'].includes(x))),
    )
    if (q.get('q')?.includes('-in:inbox'))
      list = list.filter(([, l]) => !l.some((x) => ['SENT', 'INBOX', 'DRAFT'].includes(x)))
    if (q.get('q')?.includes('"invoice"')) list = list.filter(([id]) => id === 'old')
    const after = q.get('q')?.match(/^after:(\d+)$/)
    if (after) list = list.filter(([id]) => date(id) > Number(after[1]) * 1000)
    const messages = list.slice(0, Number(q.get('maxResults'))).map(([id]) => ({ id }))
    return json({ messages, resultSizeEstimate: messages.length })
  }
  if (path === 'drafts' && req.method === 'GET' && oldRevision) {
    oldRevision = false
    const listing = new Map(drafts)
    listing.set([...listing.keys()].at(-1)!, previousDraft!)
    return json({ drafts: [...listing].map(([id, message]) => ({ id, message: { id: message } })) })
  }
  if (path === 'drafts' && req.method === 'GET' && draftLag) {
    draftLag = false
    return json({ drafts: [{ id: 'd1', message: { id: 'draft-old' } }] })
  }
  if (path === 'drafts' && req.method === 'GET')
    return json({ drafts: [...drafts].map(([id, message]) => ({ id, message: { id: message } })) })
  if (path.startsWith('drafts/') && req.method === 'GET')
    return json({ message: { id: drafts.get(path.split('/')[1]) } })
  if ((path === 'drafts' && req.method === 'POST') || (path.startsWith('drafts/') && req.method === 'PUT')) {
    draftAttempts++
    const status = draftStatus
    draftStatus = 0
    if (status === 403 || status === 429) return new Response('private-reason', { status })
    const d = await req.json<{ message: { raw: string } }>()
    if (!Buffer.from(d.message.raw, 'base64url').toString().startsWith('From: one@example.org'))
      throw Error('Draft sender wrong')
    const id = path.split('/')[1] ?? 'd' + (drafts.size + 1)
    previousDraft = drafts.get(id)
    items.delete(previousDraft ?? '')
    const mid = 'draft-' + changes.length
    drafts.set(id, mid)
    items.set(mid, ['DRAFT'])
    changes.push('draft ' + req.method)
    if (status === 503) return new Response('private-failure', { status })
    return json({ id, message: { id: mid } })
  }
  if (path === 'messages/send' && req.method === 'POST') {
    const r = await req.json<{ raw: string; threadId?: string }>()
    sent.push({ raw: Buffer.from(r.raw, 'base64url').toString(), threadId: r.threadId })
    if (failAfterSend) {
      failAfterSend = false
      return new Response(null, { status: 503 })
    }
    return json({ id: 'out-' + sent.length })
  }
  const [, id, op] = path.split('/')
  if (id === 'ancient' && req.method === 'GET' && q.get('format') === 'metadata') {
    if (!q.getAll('metadataHeaders').includes('Date') || !q.getAll('metadataHeaders').includes('Subject'))
      throw Error('Missing Find headers')
    return json({
      id,
      labelIds: ['INBOX', 'UNREAD'],
      snippet: 'Preview only',
      payload: {
        headers: [
          { name: 'Subject', value: 'lighthouse' },
          { name: 'Date', value: 'Sun, 13 Jan 2019 23:00:00 +0000' },
        ],
      },
    })
  }
  if (id === 'ancient' && req.method === 'GET' && op === 'attachments') return json({ data: 'cGRm' })
  if (id === 'ancient' && req.method === 'GET' && !op)
    return json({
      id,
      labelIds: ['INBOX', 'UNREAD'],
      internalDate: String(Date.parse('2019-01-13T23:00:00.000Z')),
      snippet: 'Full message',
      sizeEstimate: 100,
      payload: {
        headers: [{ name: 'Subject', value: 'lighthouse' }],
        mimeType: 'multipart/mixed',
        parts: [
          { mimeType: 'text/plain', body: { data: 'aGk', size: 2 } },
          { mimeType: 'application/pdf', filename: 'old.pdf', body: { attachmentId: 'pdf', size: 3 } },
        ],
      },
    })
  if (id?.match(/^draft-\d+$/)) newDraftReads++
  if (!items.has(id)) return new Response(null, { status: 404 })
  if (['modify', 'trash', 'untrash'].includes(op) && req.method === 'POST') {
    const body = await req.json<{ removeLabelIds?: string[]; addLabelIds?: string[] }>()
    const labels = new Set(items.get(id))
    if (op === 'modify') {
      for (const x of body.addLabelIds ?? []) labels.add(x)
      for (const x of body.removeLabelIds ?? []) labels.delete(x)
    } else if (op === 'trash') {
      labels.add('TRASH')
      labels.delete('INBOX')
    } else labels.delete('TRASH')
    items.set(id, [...labels])
    changes.push(op + ' ' + id)
    return json(msg(id))
  }
  if (req.method !== 'GET') throw Error('Unexpected Gmail mutation')
  if (op === 'attachments') return json({ data: Buffer.from('pdf').toString('base64url') })
  if (q.get('format') === 'raw')
    return json({ raw: Buffer.from('Subject: Original\r\n\r\nOriginal body').toString('base64url') })
  return json({
    ...msg(id),
    threadId: 'thread-' + id,
    snippet: 'Original text',
    sizeEstimate: 50,
    internalDate: String(date(id)),
    payload: {
      headers: [
        { name: 'Subject', value: 'invoice ' + id },
        { name: 'Cc', value: 'copy@example.org' },
        { name: 'Reply-To', value: 'reply@example.org' },
        { name: 'Message-ID', value: '<source@example.org>' },
      ],
      mimeType: 'multipart/mixed',
      parts: [
        { mimeType: 'text/plain', body: { data: 'aGk', size: 2 } },
        { mimeType: 'application/pdf', filename: 'demo.pdf', body: { attachmentId: 'pdf', size: 3 } },
      ],
    },
  })
}
