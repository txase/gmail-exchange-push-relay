import { testing, local, fakeGmail } from './pilot-google.ts'
// Only the isolated local test config uses this entry. It fails closed on
// unrecognized outbound URLs and never contacts Google or production.
import worker from '../src/index.ts'
export { Access } from '../src/index.ts'
import { Mailbox as DeployedMailbox } from '../src/index.ts'
import { deviceStorage } from '../src/device-storage.ts'
import { progress } from '../src/history.ts'
import type { DeviceSession, View } from '../src/folders.ts'
import { searchReport } from '../src/search-budget.ts'
import { findTimings } from '../src/find-timing.ts'

// Assertions about internal counters and draft matching belong to the
// loopback fixture. Do not expose them through the deployed owner API.
export class Mailbox extends DeployedMailbox {
  async fetch(req: Request) {
    const result = await super.fetch(req)
    if (!result.ok || new URL(req.url).pathname !== '/_health') return result
    const root = this.ctx.storage.kv
    const session = root.get<DeviceSession[]>('sessions')?.at(0)
    if (!session) return result
    const kv = deviceStorage(root, session.device)
    const inbox = kv.get<View>('view:2')
    const events = root.get<{ find?: unknown }[]>('events')
    return Response.json({
      ...(await result.json<object>()),
      fixture: {
        draftStatus: kv.get('draftStatus'),
        search: searchReport(root),
        timings: findTimings(root),
        find: events?.at(0)?.find,
        paging: progress(inbox?.state),
      },
    })
  }
}
import { Buffer } from 'node:buffer'
import { env } from 'cloudflare:workers'
const boxes = new Set<string>()
let stale = false
let read = false
let extended = false
let refuseWrite = false
let archived = false
const writes: string[] = []
globalThis.fetch = async (input, init) => {
  // Construct a real workerd Request before stubbing the network. Otherwise
  // unsupported redirect modes and request serialization errors go unnoticed.
  const req = new Request(input, init)
  const url = new URL(req.url)
  if (req.redirect !== 'manual') throw Error('Google requests must never follow redirects')
  const json = (x: unknown) => Response.json(x)
  if (url.href === 'https://www.googleapis.com/oauth2/v3/certs')
    return json({ keys: [JSON.parse(env.MOCK_JWK)] })
  if (url.href === 'https://oauth2.googleapis.com/token') {
    if (
      req.method !== 'POST' ||
      !req.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')
    )
      throw Error('Invalid token request encoding')
    const params = new URLSearchParams(await req.text())
    const code = params.get('code') || params.get('refresh_token')
    if (code === 'invalid-client')
      return Response.json(
        { error: 'invalid_client', error_description: 'PRIVATE_PROVIDER_DATA' },
        { status: 401 },
      )
    if (code === 'redirected') return Response.redirect('https://example.invalid/PRIVATE_PROVIDER_DATA', 307)
    if (code === 'old-scope')
      return json({
        access_token: 'old',
        refresh_token: 'old',
        expires_in: 3600,
        scope: 'https://www.googleapis.com/auth/gmail.readonly',
      })
    if (code === 'no-refresh')
      return json({
        access_token: 'PRIVATE_PROVIDER_DATA',
        expires_in: 300,
        scope: 'https://www.googleapis.com/auth/gmail.modify',
      })
    if (code === 'edit-one' || code === 'edit-two' || code === 'edit-extra' || code === 'edit-failed') {
      return json({
        access_token: code,
        refresh_token: code,
        expires_in: 3600,
        scope: 'https://www.googleapis.com/auth/gmail.modify' + (code === 'edit-extra' ? ' other' : ''),
      })
    }
    if (
      !['one', 'two'].includes(code!) ||
      !params.get('client_secret') ||
      (params.has('code') && !params.get('code_verifier'))
    )
      throw Error('Invalid token request')
    return json({
      access_token: code,
      refresh_token: code,
      expires_in: 3600,
      scope: 'https://www.googleapis.com/auth/gmail.modify',
    })
  }
  const token = req.headers.get('authorization')?.slice(7)
  const who = token === 'edit-failed' ? 'one' : token?.replace(/^edit-/, '')
  if (
    !who ||
    !['one', 'two'].includes(who) ||
    url.origin !== 'https://gmail.googleapis.com' ||
    !url.pathname.startsWith('/gmail/v1/users/me/')
  )
    throw Error('Unexpected outbound request')
  const path = url.pathname.split('/me/')[1]
  if (path === 'profile') return json({ emailAddress: who + '@example.org', historyId: '600' })
  if (path === 'watch' && req.method === 'POST')
    return json({ expiration: String(Date.now() + 6 * 86400000) })
  if (testing() && token === 'edit-one') return fakeGmail(path, req, url)
  if (req.method === 'POST' && path === 'messages/original/modify' && token === 'edit-one') {
    if (refuseWrite) return Response.json({ error: 'PRIVATE_PROVIDER_DATA' }, { status: 503 })
    const body = await req.json()
    if (JSON.stringify(body) === JSON.stringify({ removeLabelIds: ['UNREAD'] })) read = true
    else if (JSON.stringify(body) === JSON.stringify({ addLabelIds: ['UNREAD'] })) read = false
    else throw Error('Unexpected mutation payload')
    writes.push(read ? 'read' : 'unread')
    return json({ id: 'original', labelIds: read ? ['INBOX'] : ['INBOX', 'UNREAD'] })
  }
  if (path === 'labels') return json({ labels: [] })
  if (path === 'messages' && url.searchParams.getAll('labelIds').includes('STARRED'))
    return json({ messages: [] })
  if (req.method !== 'GET') throw Error('Unexpected write')
  if (path === 'messages' && token === 'edit-failed') return new Response(null, { status: 503 })
  if (path === 'messages' && url.searchParams.get('maxResults') === '500') {
    if (
      url.searchParams.getAll('labelIds').join() !== 'INBOX,UNREAD' ||
      url.searchParams.get('fields') !== 'messages(id),resultSizeEstimate,nextPageToken'
    )
      throw Error('Expected scoped recovery request')
    const more = url.searchParams.get('pageToken')
    return more === 'test + /'
      ? json({ messages: [{ id: 'final' }] })
      : json({
          messages: Array.from({ length: boxes.has(who) ? 29 : 28 }, (_, i) => ({
            id: 'private-id-' + i,
          })),
          nextPageToken: 'test + /',
        })
  }
  if (path === 'messages') {
    const flags = url.searchParams.getAll('labelIds').includes('UNREAD')
    let ids = boxes.has(who) ? ['new', 'original'] : ['original']
    if (flags && who === 'one') {
      if (read) ids = ids.filter((x) => x !== 'original')
      if (extended) ids = ids.concat(Array.from({ length: 28 }, (_, i) => 'older-' + i))
    }
    return json({ messages: ids.map((id) => ({ id })) })
  }
  const id = path.split('/')[1]
  if (stale && who === 'two' && id === 'new') {
    boxes.delete('two')
    return new Response(null, { status: 404 })
  }
  if (archived && url.searchParams.get('format') === 'minimal') return json({ id, labelIds: ['UNREAD'] })
  const data = Buffer.from('file-' + who)
  if (path === 'messages/' + id + '/attachments/file') return json({ data: data.toString('base64url') })
  if (path !== 'messages/' + id) throw Error('Unexpected path')
  if (url.searchParams.get('format') === 'raw')
    return json({ raw: Buffer.from('Subject: ' + who + '\r\n\r\nBody of ' + who).toString('base64url') })
  // Exercise actual Worker conversion for HTML-only and mislabeled mail.
  const body = Buffer.from('<style>ignore</style><div>Body &#111;f <b>' + who + '</b></div>')
  return json({
    id,
    labelIds: who === 'one' && id === 'original' && read ? ['INBOX'] : ['INBOX', 'UNREAD'],
    sizeEstimate: 50,
    internalDate: String(Date.now()),
    payload: {
      mimeType: 'multipart/mixed',
      headers: [
        { name: 'From', value: 'sender@example.org' },
        { name: 'Subject', value: who + '-' + id },
      ],
      parts: [
        {
          mimeType: who === 'one' ? 'text/html' : 'text/plain',
          body: { data: body.toString('base64url'), size: body.length },
        },
        { filename: 'hello.txt', mimeType: 'text/plain', body: { size: data.length, attachmentId: 'file' } },
      ],
    },
  })
}
export default {
  async fetch(req, env, ctx) {
    if (new URL(req.url).pathname === '/__localMail') {
      boxes.add('one')
      return Response.json({})
    }
    if (new URL(req.url).pathname === '/__localMissed') {
      boxes.add('two')
      return Response.json({})
    }
    if (new URL(req.url).pathname === '/__localStale') {
      stale = true
      return Response.json({})
    }
    const path = new URL(req.url).pathname
    const trial = local(path)
    if (trial) return trial
    if (path === '/__localWrites') return Response.json(writes)
    if (path === '/__localRefuse' || path === '/__localArchive' || path === '/__localNormal') {
      refuseWrite = path === '/__localRefuse'
      archived = path === '/__localArchive'
      return Response.json({})
    }
    if (path === '/__localRead' || path === '/__localUnread') {
      read = path === '/__localRead'
      return Response.json({})
    }
    if (path === '/__localOlder') {
      extended = true
      return Response.json({})
    }
    return worker.fetch(req, env, ctx)
  },
}
