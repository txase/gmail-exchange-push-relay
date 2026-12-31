import assert from 'node:assert/strict'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import {
  issueLogin,
  parseDevice,
  subkey,
  signChallenge,
  readChallenge,
  challengeSeconds,
} from '../src/credentials.ts'

const key = randomBytes(32).toString('base64url')
const header = (u, p) => 'Basic ' + Buffer.from(u + ':' + p).toString('base64')
const issued = new Set()
for (let i = 0; i < 4096; i++) {
  const { user, password, digest } = issueLogin(key, (u) => issued.has(u))
  assert(!issued.has(user))
  issued.add(user)
  assert(/^[a-z]{8}$/.test(user) && !/[ilo]/.test(user))
  assert(password.length === 16)
  assert(!/[01IiLlOoQq|!2Zz5Ss8Bb6Gg9]/.test(password))
  for (const kind of [/[A-Z]/, /[a-z]/, /[0-9]/, /[@#%&*+=?]/]) assert(kind.test(password))
  assert(/^[a-f0-9]{64}$/.test(digest))
  assert.deepEqual(parseDevice(header(user, password), key), { user, digest })
}
let calls = 0
const d = issueLogin(key, () => ++calls === 1)
assert.equal(calls, 2)
assert.throws(() => issueLogin(key, () => true))
assert.deepEqual(parseDevice(header('EXCHANGE\\' + d.user.toUpperCase(), d.password), key), {
  user: d.user,
  digest: d.digest,
})
assert.equal(parseDevice(header(d.user, d.password + ' '), key), undefined)
assert.equal(parseDevice(header(d.user, d.password.toLowerCase()), key)?.digest === d.digest, false)

// Reproduce the original issuance format with an ephemeral local test key.
const oldUser = 'mr' + randomBytes(8).toString('hex')
const seed = randomBytes(20).toString('base64url')
const oldPassword =
  seed +
  createHmac('sha256', key)
    .update('relay/1/' + oldUser + '/' + seed)
    .digest()
    .subarray(0, 16)
    .toString('base64url')
assert.deepEqual(parseDevice(header(oldUser, oldPassword), key), {
  user: oldUser,
  digest: createHash('sha256').update(oldPassword).digest('hex'),
})
assert.equal(parseDevice(header(oldUser, d.password), key), undefined)
assert.equal(parseDevice(header(d.user, oldPassword), key), undefined)
console.log(
  'PASS 4,096 readable logins, username reservation, password case, and previous login compatibility',
)

// Each additional purpose gets a key unrelated to the secret's direct uses.
const derived = subkey(key, 'find-timing')
assert.equal(derived.length, 32)
assert.deepEqual(derived, subkey(key, 'find-timing'))
assert.notDeepEqual(derived, subkey(key, 'owner-challenge'))
assert.notDeepEqual(derived, subkey(randomBytes(32).toString('base64url'), 'find-timing'))
assert.notDeepEqual(derived, Buffer.from(key, 'base64url'))
assert.notDeepEqual(derived, createHmac('sha256', key).update('find-timing').digest())
assert.throws(() => subkey('', 'find-timing'))
assert.throws(() => subkey('short', 'find-timing'))

// A challenge cookie is the relay's only record of a pending passkey request.
const origin = 'https://relay.example.org'
const value = randomBytes(32).toString('base64url')
const realNow = Date.now
try {
  const start = realNow()
  Date.now = () => start
  const signed = signChallenge(key, origin, value, false)
  const [, until, kind, tag] = signed.split('.')
  assert.equal(signed.split('.').length, 4)
  assert.equal(Number(until), start + challengeSeconds * 1000)
  assert.deepEqual(readChallenge(key, origin, signed), { value, join: false, until: Number(until) })
  assert.equal(readChallenge(key, origin, signChallenge(key, origin, value, true)).join, true)
  const other = randomBytes(32).toString('base64url')
  const later = String(Number(until) + 1)
  for (const forged of [
    '',
    value,
    [value, until, kind].join('.'),
    [value, until, kind, ''].join('.'),
    [value, until, kind, tag.slice(0, -1)].join('.'),
    [value, until, kind, tag.slice(0, -1) + (tag.endsWith('A') ? 'B' : 'A')].join('.'),
    [other, until, kind, tag].join('.'),
    [value, later, kind, tag].join('.'),
    [value, until, 'j', tag].join('.'),
    [value, until, kind, tag, 'x'].join('.'),
    signed + ' ',
  ])
    assert.equal(readChallenge(key, origin, forged), undefined, forged)
  assert.equal(readChallenge(key, 'https://relay.example.com', signed), undefined)
  assert.equal(readChallenge(key, 'http://localhost:8787', signed), undefined)
  assert.equal(readChallenge(randomBytes(32).toString('base64url'), origin, signed), undefined)
  // A tag made directly with the device key, or for a login, is not a challenge tag.
  const direct = createHmac('sha256', key)
    .update(JSON.stringify(['owner-challenge/1', origin, false, Number(until), value]))
    .digest('base64url')
  assert.equal(readChallenge(key, origin, [value, until, kind, direct].join('.')), undefined)
  Date.now = () => start + challengeSeconds * 1000 - 1
  assert(readChallenge(key, origin, signed))
  Date.now = () => start + challengeSeconds * 1000
  assert.equal(readChallenge(key, origin, signed), undefined)
} finally {
  Date.now = realNow
}
console.log('PASS separate derived keys and signed, expiring, site-bound passkey challenges')
