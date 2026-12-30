import { readFileSync } from 'node:fs'
import { productionOrigin } from './deployment.mjs'

const args = process.argv.slice(2)
const local = args[0] === '--local'
if (local) args.shift()
const code = args[0]?.toUpperCase()
if (args.length !== 1 || !/^[0-9A-F]{20}$/.test(code))
  throw Error('Use only the public pairing ID displayed on the owner’s device.')
const origin = local ? 'http://localhost:8787' : productionOrigin()
const file = local ? '.wrangler/local-enroll' : '.wrangler/enroll'
const r = await fetch(origin + '/owner/approve', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer ' + readFileSync(file, 'utf8').trim(),
    'User-Agent': 'MailRelay-Enrollment/1.0',
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({ code }),
  redirect: 'error',
  signal: AbortSignal.timeout(20000),
})
if (!r.ok) throw Error('Enrollment failed, HTTP ' + r.status)
console.log('Passkey approved. Sign in with that passkey to continue.')
