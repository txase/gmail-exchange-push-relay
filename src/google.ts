import { searchScope } from './search-budget.ts'
import { randomBytes, createHash, createCipheriv, createDecipheriv } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose'

import { site } from './site.ts'

export const callback = site + '/oauth/google/callback'
export const audience = site + '/push/gmail'
const readScope = 'https://www.googleapis.com/auth/gmail.readonly'
const modifyScope = 'https://www.googleapis.com/auth/gmail.modify'
export type Config = { project: string; client: string; secret: string; push: boolean }
export type Grant = Config & { refresh: string; email: string }
export type Token = { access_token: string; expires_in: number; refresh_token?: string; scope?: string }
type Event = { subscription: string; message: { data: string; messageId: string } }
const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'))
export async function notification(auth: string, input: string, keys: JWTVerifyGetKey = googleKeys) {
  const bearer = /^Bearer ([\w.-]{40,4096})$/.exec(auth)
  if (!bearer) throw Error('Missing authentication')
  const { payload } = await jwtVerify(bearer[1], keys, {
    issuer: ['https://accounts.google.com', 'accounts.google.com'],
    audience,
    algorithms: ['RS256'],
    requiredClaims: ['exp', 'iat', 'sub'],
    maxTokenAge: '65m',
    clockTolerance: 30,
  })
  const event = JSON.parse(input) as Event
  const project = /^projects\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/subscriptions\/gmail-relay-push$/.exec(
    event.subscription,
  )?.[1]
  if (
    !project ||
    payload.email_verified !== true ||
    payload.email !== 'relay-push@' + project + '.iam.gserviceaccount.com'
  )
    throw Error('Wrong identity')
  const body = JSON.parse(Buffer.from(event.message.data, 'base64url').toString())
  if (typeof body.relaySetup === 'string' && /^[\w-]{43}$/.test(body.relaySetup))
    return { project, probe: body.relaySetup as string }
  if (
    !/^\d{1,24}$/.test(String(body.historyId)) ||
    typeof body.emailAddress !== 'string' ||
    body.emailAddress.length > 254
  )
    throw Error('Invalid event')
  return { project, email: body.emailAddress.toLowerCase(), history: String(body.historyId) }
}
export function config(data: Record<string, string>): Config {
  const { project, client, secret } = data
  if (
    ![project, client, secret].every((x) => typeof x === 'string') ||
    !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project) ||
    !/^\d+-[\w-]{5,110}\.apps\.googleusercontent\.com$/.test(client) ||
    !/^[\w-]{16,256}$/.test(secret)
  )
    throw Error('Invalid configuration')
  return { project, client, secret, push: data.push === 'yes' }
}
export function seal(key: string, context: string, data: unknown) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64url'), iv)
  cipher.setAAD(Buffer.from(context))
  const value = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), value]).toString('base64url')
}
export function unseal<T>(key: string, context: string, blob: string): T {
  const raw = Buffer.from(blob, 'base64url')
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'base64url'), raw.subarray(0, 12))
  decipher.setAAD(Buffer.from(context))
  decipher.setAuthTag(raw.subarray(12, 28))
  return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString())
}
export function authorize(conf: Config, state: string, verifier: string, email?: string) {
  return (
    'https://accounts.google.com/o/oauth2/v2/auth?' +
    new URLSearchParams({
      client_id: conf.client,
      redirect_uri: callback,
      response_type: 'code',
      access_type: 'offline',
      state,
      scope: modifyScope,
      ...(email ? { login_hint: email } : {}),
      prompt: 'select_account consent',
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    })
  )
}
// Workers with the pinned compatibility date reject redirect: 'error'.
// With manual redirects each caller must reject non-2xx responses. No auth
// headers, client secret or grant can be forwarded to a redirect target.
const failures = {
  client:
    'Google rejected the web client. Check that its client ID and client secret come from the same Web application in Google Auth Platform.',
  code: 'Google rejected the one-time authorization. Start Connect Gmail again in this tab.',
  exchange: 'The relay could not exchange the authorization code with Google. Try Connect Gmail again.',
  redirect: 'Google returned an unexpected redirect. The relay stopped without forwarding credentials.',
  permission:
    'Google did not grant the requested Gmail permission. Check Data Access in Google Auth Platform and approve the requested access.',
  mismatch:
    'Choose the same Gmail address as the one selected in the dashboard. Your existing connection was left unchanged.',
  offline: 'Google did not return a refresh token. Reconnect Gmail and approve offline access.',
  profile:
    'The relay could not read the Gmail profile. Check that the Gmail API is enabled and this account has an active Gmail inbox.',
  busy: 'Google temporarily limited requests. Wait a few minutes and reconnect Gmail.',
  inbox: 'The first Inbox sync failed. Try connecting the mailbox again in a few minutes.',
  storage: 'The relay could not finish saving the mailbox. Try Connect Gmail again.',
  denied:
    'Google did not authorize access. Check that this address is a test user and approve the requested Gmail permission.',
  interrupted: 'Authorization did not finish. Start Connect Gmail again in this tab.',
  limit: 'This relay cannot add that account. It supports up to eight Gmail addresses.',
} as const
// Only these fixed messages may reach the owner. Never include provider
// response text, the callback URL, a token, or an exception string.
export class ConnectionFailure extends Error {
  readonly status?: number
  readonly issue: keyof typeof failures
  constructor(issue: keyof typeof failures, status?: number) {
    super(failures[issue])
    this.issue = issue
    this.status = status
  }
}
export async function exchange(
  conf: Config,
  params: { code: string; verifier: string } | { refresh: string },
) {
  const body = new URLSearchParams({ client_id: conf.client, client_secret: conf.secret })
  if ('code' in params) {
    body.set('grant_type', 'authorization_code')
    body.set('code', params.code)
    body.set('code_verifier', params.verifier)
    body.set('redirect_uri', callback)
  } else {
    body.set('grant_type', 'refresh_token')
    body.set('refresh_token', params.refresh)
  }
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body,
    redirect: 'manual',
    signal: AbortSignal.timeout(10000),
  })
  if (response.status >= 300 && response.status < 400) throw new ConnectionFailure('redirect')
  if (response.status === 429 || response.status >= 500) throw new ConnectionFailure('busy', response.status)
  if (!response.ok) {
    const problem = await response.json<{ error?: string }>().catch(() => null)
    if (problem?.error === 'invalid_client' || problem?.error === 'unauthorized_client')
      throw new ConnectionFailure('client')
    if (problem?.error === 'invalid_grant') throw new ConnectionFailure('code')
    if (problem?.error === 'invalid_scope') throw new ConnectionFailure('permission')
    throw new ConnectionFailure('exchange')
  }
  const result = (await response.json()) as Token
  if (!result.access_token || !Number.isFinite(result.expires_in)) throw new ConnectionFailure('exchange')
  // An authorization code must prove the requested access. Refresh responses
  // may omit scope when unchanged. Never infer write consent from a token.
  if ('code' in params || result.scope !== undefined) {
    const scopes = new Set((result.scope ?? '').split(/\s+/))
    if (!scopes.has(modifyScope) || [...scopes].some((v) => v !== readScope && v !== modifyScope))
      throw new ConnectionFailure('permission')
  }
  if ('code' in params && !result.refresh_token) throw new ConnectionFailure('offline')
  return result
}
export class TooLarge extends Error {}
export class GmailNotFound extends Error {}
export class GmailHttpError extends Error {
  readonly status: number
  readonly quota: boolean
  constructor(status: number, quota = false) {
    super('Gmail request failed')
    this.status = status
    this.quota = quota
  }
}
export async function gmail<T>(
  token: string,
  resource: string,
  body?: object,
  max = 1024 * 1024,
  method?: 'PUT',
): Promise<T> {
  const response = await gmailRequest(token, resource, {
    method: method ?? (body ? 'POST' : 'GET'),
    body: body ? JSON.stringify(body) : undefined,
  })
  return readJson<T>(response, max)
}

// Keep redirects, errors and search metering identical for streams and JSON.
export async function gmailRequest(
  token: string,
  resource: string,
  options: { method?: string; body?: BodyInit; mediaType?: string; large?: boolean } = {},
) {
  const meter = searchScope.getStore()
  const { method = 'GET', body, mediaType, large } = options
  if (method === 'GET') meter?.charge(resource)
  const base = mediaType ? 'https://gmail.googleapis.com/upload' : 'https://gmail.googleapis.com'
  const r = await fetch(base + '/gmail/v1/users/me/' + resource, {
    redirect: 'manual',
    signal: AbortSignal.timeout(large ? 120000 : 15000),
    method,
    headers: { authorization: 'Bearer ' + token, 'Content-Type': mediaType ?? 'application/json' },
    body,
  })
  if (r.status >= 300 && r.status < 400) throw new ConnectionFailure('redirect')
  if (!r.ok && r.status !== 403) meter?.failure(r.status, undefined, r.headers.get('Retry-After'))
  if (r.status === 429 || r.status >= 500) throw new ConnectionFailure('busy', r.status)
  if (r.status === 404) throw new GmailNotFound()
  if (r.status === 403) {
    // Never retain Google's error payload, which can include private search terms.
    const body = await r.json<{ error?: { errors?: { reason?: string }[] } }>().catch(() => null)
    const errors = body?.error?.errors
    const reason = ['userRateLimitExceeded', 'rateLimitExceeded', 'dailyLimitExceeded', 'quotaExceeded'].find(
      (name) => Array.isArray(errors) && errors.some((e) => e?.reason === name),
    )
    meter?.failure(r.status, reason, r.headers.get('Retry-After'))
    throw new GmailHttpError(r.status, !!reason)
  }
  if (!r.ok) throw new GmailHttpError(r.status)
  if (!r.body) throw Error('Gmail response missing')
  return r.body
}

export async function readJson<T>(stream: ReadableStream<Uint8Array>, max: number): Promise<T> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const c of stream.values()) {
    size += c.byteLength
    if (size > max) throw new TooLarge()
    chunks.push(c)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}
export async function connect(conf: Config, code: string, verifier: string) {
  const token = await exchange(conf, { code, verifier }).catch((e) => {
    throw e instanceof ConnectionFailure ? e : new ConnectionFailure('exchange')
  })
  const me = await gmail<{ emailAddress: string }>(token.access_token, 'profile').catch((e) => {
    throw e instanceof ConnectionFailure ? e : new ConnectionFailure('profile')
  })
  if (!me.emailAddress || !/^[^\s@]+@[^\s@]+$/.test(me.emailAddress)) throw new ConnectionFailure('profile')
  const grant: Grant = { ...conf, refresh: token.refresh_token!, email: me.emailAddress.toLowerCase() }
  return { grant, token }
}
export async function watch(token: string, project: string) {
  const res = await gmail<{ expiration: string }>(token, 'watch', {
    topicName: 'projects/' + project + '/topics/gmail-relay',
  })
  if (!(Number(res.expiration) > Date.now())) throw Error('No watch')
  return Number(res.expiration)
}
