import assert from 'node:assert/strict'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { issueLogin, parseDevice } from '../src/credentials.ts'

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
