import { DurableObject } from 'cloudflare:workers'
import { Buffer } from 'node:buffer'
import { hash, match, random, issueLogin } from './credentials.ts'
import {
  generateRegistrationOptions,
  generateAuthenticationOptions,
  verifyRegistrationResponse,
  verifyAuthenticationResponse,
  type WebAuthnCredential,
  type RegistrationResponseJSON,
  type AuthenticationResponseJSON,
} from '@simplewebauthn/server'
import type { Env } from './index.ts'
import { address } from './mail.ts'

import { site } from './site.ts'
import { ConnectionFailure, seal, unseal, authorize, connect, config, type Config } from './google.ts'
type Attempt = {
  until: number
  state: string
  session: string
  verifier: string
  version: string
  modifyBox?: string
}
type Registry = { project: string; push: boolean; blob: string }

export function originFor(url: URL) {
  if (url.origin === site) return site
  if (url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)) return url.origin
  return ''
}
export const securityHeaders = {
  'Cache-Control': 'private, no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Frame-Options': 'DENY',
  'X-Robots-Tag': 'noindex, nofollow',
}
export function json(value: unknown, status = 200, cookie?: string) {
  const headers = new Headers(securityHeaders)
  if (cookie) headers.set('Set-Cookie', cookie)
  return Response.json(value, { status, headers })
}
export function error(message = 'Sign in again.', code = 401) {
  return json({ error: message }, code)
}
type Device = { user: string; digest: string; box: string; label: string; created: number; bound?: string }
type Challenge = { value: string; until: number; join: boolean }
type Setup = {
  project: string
  create: boolean
  personal: boolean
  nonce: string
  until: number
  verified?: number
}
type Pending = { code: string; until: number; key: WebAuthnCredential }
type Session = { id: string; until: number }
export type Account = { id: string; email: string }
export const demo: Account = { id: 'demo', email: address }
function cookieName(origin: string, name: string) {
  return (origin === site ? '__Host-' : '') + 'relay-' + name
}
function cookie(origin: string, name: string, value: string, seconds: number) {
  return (
    cookieName(origin, name) +
    '=' +
    value +
    '; HttpOnly; Path=/; SameSite=' +
    (name === 'sid' ? 'Lax' : 'Strict') +
    '; Max-Age=' +
    seconds +
    (origin === site ? '; Secure' : '')
  )
}
function readCookie(req: Request, origin: string, name: string) {
  const key = cookieName(origin, name) + '='
  return (
    (req.headers.get('Cookie') ?? '')
      .split(';')
      .map((x) => x.trim())
      .find((x) => x.startsWith(key))
      ?.slice(key.length) ?? ''
  )
}
export class Access extends DurableObject<Env> {
  private get kv() {
    return this.ctx.storage.kv
  }
  private get devices() {
    return this.kv.get<Device[]>('devices') ?? []
  }
  private get accounts() {
    return this.kv.get<Account[]>('accounts') ?? [demo]
  }
  private recent<T extends { until: number }>(key: string) {
    return (this.kv.get<T[]>(key) ?? []).filter((x) => x.until > Date.now())
  }
  private session(req: Request, origin: string) {
    const id = hash(readCookie(req, origin, 'sid'))
    return this.recent<Session>('sessions').find((x) => match(id, x.id))
  }
  private validInvite(req: Request, origin: string) {
    const invitation = req.headers.get('X-Relay-Setup')
    const [until, digest] = (this.env.FIRST_OWNER ?? '').split('.')
    return !!(
      invitation &&
      origin === site &&
      /^[\w-]{43}$/.test(invitation) &&
      Number(until) > Date.now() &&
      digest &&
      match(hash(invitation), digest)
    )
  }
  private async begin(req: Request, origin: string) {
    const join = !this.kv.get('owner')
    const rpID = new URL(origin).hostname
    const options = join
      ? await generateRegistrationOptions({
          rpID,
          rpName: 'Mail Relay',
          userName: 'Relay owner',
          attestationType: 'none',
          authenticatorSelection: { userVerification: 'required', residentKey: 'required' },
          supportedAlgorithmIDs: [-7, -257],
        })
      : await generateAuthenticationOptions({ rpID, userVerification: 'required' })
    const challenge = { join, value: options.challenge, until: Date.now() + 180000 }
    this.kv.put('challenges', [challenge, ...this.recent<Challenge>('challenges').slice(0, 31)])
    return json(
      { join, options, autoApprove: join && this.validInvite(req, origin) },
      200,
      cookie(origin, 'challenge', challenge.value, 180),
    )
  }
  private async finish(req: Request, origin: string) {
    const input = await req.json<RegistrationResponseJSON | AuthenticationResponseJSON>()
    const value = readCookie(req, origin, 'challenge'),
      list = this.recent<Challenge>('challenges')
    const found = list.find((x) => x.value === value)
    if (!found) return error('That request expired. Try again.', 400)
    this.kv.put(
      'challenges',
      list.filter((x) => x !== found),
    )
    const checks = {
      expectedOrigin: origin,
      expectedRPID: new URL(origin).hostname,
      expectedChallenge: value,
      requireUserVerification: true,
    }
    const owner = this.kv.get<WebAuthnCredential>('owner')
    if (found.join && !owner) {
      const result = await verifyRegistrationResponse({
        ...checks,
        response: input as RegistrationResponseJSON,
        supportedAlgorithmIDs: [-7, -257],
      })
      if (!result.verified || !result.registrationInfo.userVerified || this.kv.get('owner')) return error()
      const key = result.registrationInfo.credential
      // Only the newly verified credential can use the install link.
      // Do the final owner check and write together, without awaiting I/O.
      if (this.validInvite(req, origin)) {
        this.kv.put('owner', key)
        this.kv.delete('pending')
        this.kv.delete('challenges')
        return json({ approved: true }, 200, cookie(origin, 'challenge', '', 0))
      }
      // A public reference to the new credential, never sufficient to sign in.
      const code = hash(key.id + ':' + Buffer.from(key.publicKey).toString('base64url'))
        .slice(0, 20)
        .toUpperCase()
      const pending = { code, until: Date.now() + 30 * 60 * 1000, key }
      this.kv.put('pending', [pending, ...this.recent<Pending>('pending').slice(0, 15)])
      return json({ code }, 200, cookie(origin, 'challenge', '', 0))
    }
    if (!owner || found.join || owner.id !== input.id) return error('Use the approved passkey.', 403)
    const result = await verifyAuthenticationResponse({
      ...checks,
      credential: owner,
      response: input as AuthenticationResponseJSON,
    })
    if (!result.verified || !result.authenticationInfo.userVerified) return error()
    const current = this.kv.get<WebAuthnCredential>('owner')
    if (!current || current.id !== owner.id || current.counter !== owner.counter) return error()
    if (current.counter !== result.authenticationInfo.newCounter)
      this.kv.put('owner', { ...current, counter: result.authenticationInfo.newCounter })
    const secret = random()
    this.kv.put('sessions', [
      { id: hash(secret), until: Date.now() + 900000 },
      ...this.recent<Session>('sessions').slice(0, 5),
    ])
    return json({ ok: true }, 200, cookie(origin, 'sid', secret, 900))
  }
  private approve(code: string) {
    if (this.kv.get('owner')) return error('Owner already set.', 409)
    const entry = this.recent<Pending>('pending').find((x) => x.code === code)
    if (!entry) return error('Registration expired or not found.', 404)
    this.kv.put('owner', entry.key)
    this.kv.delete('pending')
    this.kv.delete('challenges')
    return json({ approved: true })
  }
  private checkPhone(input: { user: string; digest: string; device: string; queryUser: string }) {
    const devices = this.devices
    const d = devices.find((x) => x.user === input.user)
    if (!d || !match(d.digest, input.digest)) return error()
    const account = this.accounts.find((a) => a.id === d.box)
    if (!account) return error()
    if (
      input.queryUser &&
      ![d.user, account.email.toLowerCase()].includes(input.queryUser.toLowerCase().split('\\').at(-1)!)
    )
      return error()
    if (input.device) {
      if (d.bound && d.bound !== input.device) return error()
      if (!d.bound) {
        if (Date.now() > d.created + 900000) return error()
        d.bound = input.device
        this.kv.put('devices', devices)
      }
    }
    return json({ box: d.box, bound: input.device ? undefined : d.bound })
  }
  private async revoke(d: Device) {
    this.kv.put(
      'devices',
      this.devices.filter((x) => x.user !== d.user),
    )
    if (d.bound) {
      const r = await this.env.MAIL.getByName(d.box).fetch('https://mailbox/_revoke?id=' + d.bound, {
        method: 'POST',
      })
      if (!r.ok) return error('Sign-in disabled. A waiting connection may take a heartbeat to close.', 503)
    }
    return json({ ok: true })
  }
  private google() {
    return this.kv.get<Registry>('google')
  }
  private mail(id: string, path: string, data: unknown = {}) {
    return this.env.MAIL.getByName(id).fetch('https://mailbox/_' + path, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }
  private async callback(data: Record<string, string>, session: Session) {
    const attempt = this.kv.get<Attempt>('oauth')
    const stored = this.google()
    if (
      !stored ||
      !attempt ||
      attempt.until <= Date.now() ||
      attempt.session !== session.id ||
      attempt.version !== hash(stored.blob) ||
      !data.state ||
      !match(hash(data.state), attempt.state)
    )
      return error('Invalid authorization.', 403)
    this.kv.delete('oauth')
    if (!data.code) throw new ConnectionFailure(data.denied ? 'denied' : 'interrupted')
    const conf = unseal<Config>(this.env.VAULT_KEY, 'config', stored.blob)
    const { grant, token } = await connect(
      { ...conf, modify: !!attempt.modifyBox },
      data.code,
      attempt.verifier,
    )
    if (
      !this.recent<Session>('sessions').some((x) => x.id === session.id) ||
      this.google()?.blob !== stored.blob
    )
      return error()
    const old = this.accounts.find((a) => a.email === grant.email)
    if (attempt.modifyBox && old?.id !== attempt.modifyBox) throw new ConnectionFailure('mismatch')
    if (old?.id === 'demo' || (!old && this.accounts.length >= 9)) throw new ConnectionFailure('limit')
    // Reauthorization retains the mapping only when Google identifies the same address.
    const id = old?.id ?? 'gmail-' + random(16)
    const encrypted = seal(this.env.VAULT_KEY, id, grant)
    const r = await this.mail(id, 'connect', {
      id,
      encrypted,
      token: { access_token: token.access_token, expires_in: token.expires_in },
    })
    if (!r.ok) throw new ConnectionFailure('inbox')
    if (
      this.google()?.blob !== stored.blob ||
      !this.recent<Session>('sessions').some((x) => x.id === session.id) ||
      (old ? !this.accounts.some((a) => a.id === id) : this.accounts.some((a) => a.email === grant.email))
    ) {
      if (!this.accounts.some((a) => a.id === id)) await this.mail(id, 'disconnect')
      return error('Try connecting again.', 409)
    }
    if (!old) this.kv.put('accounts', [...this.accounts, { id, email: grant.email }])
    return json({ ok: true })
  }
  async fetch(req: Request) {
    try {
      const path = new URL(req.url).pathname
      // Internal calls are available only on the Worker binding.
      if (path === '/setup-event') {
        const { project, probe } = await req.json<{ project: string; probe: string }>()
        const setup = this.kv.get<Setup>('setup')
        if (
          setup &&
          setup.project === project &&
          setup.until > Date.now() &&
          !setup.verified &&
          match(setup.nonce, probe)
        ) {
          this.kv.put('setup', { ...setup, verified: Date.now() })
        }
        // Acknowledge duplicates and expired probes without touching a mailbox.
        return new Response(null, { status: 204 })
      }
      if (path === '/notify') {
        const { project, email, history } = await req.json<{
          project: string
          email: string
          history: string
        }>()
        const g = this.google()
        if (!g?.push || g.project !== project) return error('Invalid project.', 403)
        const account = this.accounts.find((a) => a.id !== 'demo' && a.email === email)
        if (!account) return new Response(null, { status: 204 })
        return this.mail(account.id, 'notify', { history })
      }
      if (path === '/phone') return this.checkPhone(await req.json())
      if (path === '/approve') return this.approve((await req.json<{ code: string }>()).code)
      const origin = originFor(new URL(req.headers.get('X-Relay-Origin')!))
      if (!origin) return error()
      if (path === '/owner/begin') return this.begin(req, origin)
      if (path === '/owner/finish') return await this.finish(req, origin)
      const data = req.method === 'POST' ? await req.json<Record<string, string>>() : {}
      const session = this.session(req, origin)
      if (!session) return error()
      if (path === '/callback') {
        try {
          const result = await this.callback(data, session)
          if (result.ok) this.kv.delete('connectionFailure')
          return result
        } catch (e) {
          const issue = e instanceof ConnectionFailure ? e : new ConnectionFailure('storage')
          this.kv.put('connectionFailure', { session: session.id, message: issue.message })
          return error('Gmail connection did not finish.', 400)
        }
      }
      if (path === '/owner/prepare-project') {
        if (this.accounts.length > 1) return error('A mailbox is already connected.', 409)
        if (typeof data.project !== 'string' || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(data.project))
          return error('Enter a Google Cloud project ID.', 400)
        const setup: Setup = {
          project: data.project,
          create: data.create === 'yes',
          personal: data.mode === 'personal',
          nonce: random(),
          until: Date.now() + 60 * 60 * 1000,
        }
        this.kv.put('setup', setup)
        return json({ nonce: setup.nonce })
      }
      if (path === '/owner/project-status') {
        const s = this.kv.get<Setup>('setup')
        if (!s) return json({})
        const { nonce, ...status } = s
        // Resume the same pending script. An event may already be in flight.
        return json(
          data.resume === 'yes' && !s.verified && s.until > Date.now() ? { ...status, nonce } : status,
        )
      }
      if (path === '/owner/device-status') {
        const device = this.devices.find(
          (d) => d.box !== 'demo' && d.user === data.user && d.box === data.box,
        )
        if (!device) return error('This app login was removed. Refresh your dashboard.', 404)
        if (!device.bound) return json({ paired: false, expired: device.created + 900000 <= Date.now() })
        return this.mail(device.box, 'device-status', { device: device.bound })
      }
      if (path === '/owner/config') {
        if (this.accounts.length > 1) return error('Disconnect Gmail accounts before changing projects.', 409)
        const conf = config(data)
        const setup = this.kv.get<Setup>('setup')
        if (conf.push && (setup?.project !== conf.project || !setup.verified))
          return error('Run the Cloud Shell check for this project before enabling push.', 409)
        const blob = seal(this.env.VAULT_KEY, 'config', conf)
        this.kv.delete('setup')
        this.kv.put('google', { blob, project: conf.project, push: conf.push })
        this.kv.delete('oauth')
        this.kv.delete('connectionFailure')
        return json({ ok: true })
      }
      if (path === '/owner/connect') {
        const stored = this.google()
        if (!stored) return error('Set up a Google project first.', 400)
        const conf = unseal<Config>(this.env.VAULT_KEY, 'config', stored.blob)
        const target =
          data.mode === 'read-sync'
            ? this.accounts.find((a) => a.id !== 'demo' && a.id === data.box)
            : undefined
        if (data.mode !== undefined && !target) return error('Choose a linked Gmail account.', 400)
        const state = random(),
          verifier = random(48)
        this.kv.delete('connectionFailure')
        this.kv.put('oauth', {
          until: Date.now() + 600000,
          state: hash(state),
          session: session.id,
          verifier,
          version: hash(stored.blob),
          modifyBox: target?.id,
        })
        return json({ url: authorize({ ...conf, modify: !!target }, state, verifier, target?.email) })
      }
      if (
        path === '/owner/disconnect' ||
        path === '/owner/resync' ||
        path === '/owner/health' ||
        path === '/owner/label-names' ||
        path === '/owner/export-unread' ||
        path === '/owner/disable-read-sync' ||
        path === '/owner/unread-window' ||
        path === '/owner/capture-unread'
      ) {
        const account = this.accounts.find((a) => a.id !== 'demo' && a.id === data.box)
        if (!account) return error('Mailbox not found.', 404)
        if (path === '/owner/disable-read-sync' && this.kv.get<Attempt>('oauth')?.modifyBox === account.id)
          this.kv.delete('oauth')
        if (path === '/owner/unread-window')
          return this.mail(account.id, 'unread-window', { mode: data.mode })
        if (path !== '/owner/disconnect') return this.mail(account.id, path.split('/')[2])
        // Stop accepting requests before deleting the grant and closing sockets.
        this.kv.put(
          'devices',
          this.devices.filter((d) => d.box !== account.id),
        )
        this.kv.put(
          'accounts',
          this.accounts.filter((a) => a.id !== account.id),
        )
        return this.mail(account.id, 'disconnect')
      }
      if (path === '/check') return json({ ok: true })
      if (path === '/owner/logout') {
        this.kv.put(
          'sessions',
          this.recent<Session>('sessions').filter((x) => x.id !== session.id),
        )
        return json({ ok: true }, 200, cookie(origin, 'sid', '', 0))
      }
      if (path === '/owner/list') {
        const issue = this.kv.get<{ session: string; message: string }>('connectionFailure')
        return json({
          connectionError: issue?.session === session.id ? issue.message : undefined,
          accounts: this.accounts,
          google: this.google()?.project,
          push: this.google()?.push,
          until: session.until,
          devices: this.devices.map(({ user, label, created, bound, box }) => ({
            user,
            label,
            created,
            box,
            state: bound ? 'Connected' : created + 900000 < Date.now() ? 'Expired' : 'Waiting for setup',
          })),
        })
      }
      if (path === '/owner/issue') {
        const list = this.devices
        if (list.length >= 24) return error('Remove an old device first.', 409)
        const box = this.accounts.find((a) => a.id === data.box)
        if (!box || typeof data.label !== 'string' || !data.label.trim() || data.label.length > 48)
          return error('Choose an account and name the device.', 400)
        // Device IDs include the username. Reserve it even after revocation
        // so a future device can't inherit an old sync cursor or tombstone.
        const { user, password, digest } = issueLogin(
          this.env.DEVICE_KEY,
          (candidate) => list.some((d) => d.user === candidate) || !!this.kv.get('issued:' + candidate),
        )
        this.kv.put('issued:' + user, true)
        const d: Device = {
          user,
          label: data.label.trim(),
          created: Date.now(),
          box: box.id,
          digest,
        }
        this.kv.put('devices', [...list, d])
        return json({ user, password, email: box.email, created: d.created })
      }
      if (path === '/owner/scroll') {
        const d = this.devices.find((x) => x.user === data.user && x.box === 'demo')
        if (
          !d?.bound ||
          !['start', 'top', 'bottom', 'finish', 'paging', 'unpage', 'stop'].includes(data.mode)
        )
          return error('Choose a paired Test inbox login.', 400)
        return this.mail('demo', 'scroll', { user: d.user, device: d.bound, mode: data.mode })
      }
      if (path === '/owner/pilot') {
        const d = this.devices.find((x) => x.user === data.user && x.box === data.box)
        if (!d?.bound || d.box === 'demo' || !this.accounts.some((x) => x.id === d.box))
          return error('Select a paired Gmail login.', 400)
        return this.mail(d.box, 'pilot', {
          user: d.user,
          device: d.bound,
          mode: data.mode,
          organize: data.organize,
          inboxPushOnly: data.inboxPushOnly,
          send: data.send,
          drafts: data.drafts,
          limit: data.limit,
        })
      }
      if (path === '/owner/reload') {
        const d = this.devices.find((x) => x.user === data.user)
        if (!d?.bound || d.box === 'demo' || !this.accounts.some((x) => x.id === d.box))
          return error('Choose a paired Gmail login.', 400)
        return this.mail(d.box, 'reload', { device: d.bound })
      }
      if (path === '/owner/revoke') {
        const d = this.devices.find((x) => x.user === data.user)
        return d ? await this.revoke(d) : error('Device not found.', 404)
      }
      return error('Not found.', 404)
    } catch {
      return error('Could not complete the request. Please try again.', 400)
    }
  }
}
