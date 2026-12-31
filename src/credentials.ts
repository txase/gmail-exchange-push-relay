import { Buffer } from 'node:buffer'
import { randomBytes, randomInt, createHmac, createHash, timingSafeEqual } from 'node:crypto'

export function hash(value: string) {
  return createHash('sha256').update(value).digest('hex')
}
export function random(bytes = 32) {
  return randomBytes(bytes).toString('base64url')
}
export function match(a: string, b: string) {
  const x = Buffer.from(a),
    y = Buffer.from(b)
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y)
}

// One character per hex digit. All usernames are lowercase, with no i, l or o.
const letters = 'acdefhjkmnprtwxy'
const groups = ['ACDEFHJKMNPRTUVWXY', 'adefhjmnrt', '347', '@#%&*+=?']
const alphabet = groups.join('')
const length = 16

function passwordForMail() {
  // Draw uniformly from all strings that contain at least one of each class.
  for (;;) {
    let value = ''
    for (let i = 0; i < length; i++) value += alphabet[randomInt(alphabet.length)]
    if (groups.every((group) => [...value].some((c) => group.includes(c)))) return value
  }
}

function keyed(key: string, value: string) {
  if (!key || key.length < 40) throw Error('Device authorization unavailable')
  return createHmac('sha256', key).update(value).digest()
}

// A Worker secret never keys a second purpose directly. Each additional
// use gets its own key, which reveals nothing about the secret or its siblings.
export function subkey(secret: string, purpose: string) {
  if (!secret || secret.length < 40) throw Error('Key unavailable')
  return createHmac('sha256', secret)
    .update('relay/subkey/1/' + purpose)
    .digest()
}

// A pending passkey challenge lives only in the browser, as a cookie the
// relay authenticates on return. Asking for a challenge therefore stores
// nothing. The tag covers what the relay would otherwise have to remember:
// the site, whether a passkey is being created or used, and the deadline.
export type Challenge = { value: string; until: number; join: boolean }
export const challengeSeconds = 180
function challengeTag(secret: string, origin: string, c: Challenge) {
  return createHmac('sha256', subkey(secret, 'owner-challenge'))
    .update(JSON.stringify(['owner-challenge/1', origin, c.join, c.until, c.value]))
    .digest('base64url')
}
export function signChallenge(secret: string, origin: string, value: string, join: boolean) {
  const c = { value, join, until: Date.now() + challengeSeconds * 1000 }
  return [value, c.until, join ? 'j' : 'a', challengeTag(secret, origin, c)].join('.')
}
export function readChallenge(secret: string, origin: string, token: string): Challenge | undefined {
  const parts = /^([\w-]{22,128})\.(\d{13})\.([ja])\.([\w-]{43})$/.exec(token)
  if (!parts) return
  const c = { value: parts[1], until: Number(parts[2]), join: parts[3] === 'j' }
  if (!match(challengeTag(secret, origin, c), parts[4]) || c.until <= Date.now()) return
  return c
}

// The short public username filters invalid pairs before the registry lookup.
// Authorization still requires a constant-time match of the full verifier in
// the registry, followed by the usual mailbox and device binding checks.
function username(key: string, password: string) {
  const bytes = keyed(key, 'relay/2/name/' + password)
  let name = ''
  for (const byte of bytes.subarray(0, 4)) name += letters[byte >> 4] + letters[byte & 15]
  return name
}
function verifier(key: string, user: string, password: string) {
  return keyed(key, 'relay/2/verify/' + user + '/' + password).toString('hex')
}
export function issueLogin(key: string, inUse: (name: string) => boolean) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const password = passwordForMail(),
      user = username(key, password)
    if (!inUse(user)) return { user, password, digest: verifier(key, user, password) }
  }
  throw Error('Could not reserve a username')
}

export function parseDevice(auth: string, key: string) {
  if (!/^Basic [A-Za-z0-9+/]{20,160}={0,2}$/i.test(auth)) return
  const pair = Buffer.from(auth.slice(6), 'base64').toString('utf8')
  const parts = /^(?:[^\\:\r\n]{0,63}\\)?([a-z]{8}|mr[a-f0-9]{16}):([!-~]+)$/i.exec(pair)
  if (!parts) return
  const user = parts[1].toLowerCase(),
    password = parts[2]
  if (user.length === 8) {
    if (password.length !== length || ![...password].every((c) => alphabet.includes(c))) return
    if (!match(username(key, password), user)) return
    return { user, digest: verifier(key, user, password) }
  }

  // Version 1 was issued with a 27-character seed plus a 22-character MAC.
  // Existing logins keep the original digest and can still be revoked.
  if (!/^[A-Za-z0-9_-]{49}$/.test(password)) return
  const mac = keyed(key, 'relay/1/' + user + '/' + password.slice(0, 27))
    .subarray(0, 16)
    .toString('base64url')
  if (!match(mac, password.slice(27))) return
  return { user, digest: hash(password) }
}
