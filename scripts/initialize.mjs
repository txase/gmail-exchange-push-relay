import { createHash, randomBytes } from 'node:crypto'
import { writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { productionOrigin } from './deployment.mjs'

const local = process.argv[2] === '--local'
if (process.argv.length !== (local ? 3 : 2)) throw Error('Expected no argument or --local.')
if (!local) productionOrigin()
mkdirSync('.wrangler', { recursive: true, mode: 0o700 })
const enrollment = local ? '.wrangler/local-enroll' : '.wrangler/enroll'
const file = local ? '.dev.vars' : '.wrangler/production.json'
if (local && existsSync(enrollment) && existsSync(file)) process.exit(0)
if (existsSync(enrollment) || existsSync(file)) throw Error('Refusing to replace existing keys.')
const make = () => randomBytes(32).toString('base64url')
const secret = make()
const keys = {
  APPROVE_HASH: createHash('sha256').update(secret).digest('hex'),
  VAULT_KEY: make(),
  DEVICE_KEY: make(),
}
const options = { mode: 0o600, flag: 'wx' }
writeFileSync(enrollment, secret, options)
writeFileSync(
  file,
  local
    ? Object.entries(keys)
        .map(([key, value]) => key + '=' + value)
        .join('\n') + '\n'
    : JSON.stringify(keys),
  options,
)
console.log(
  local
    ? 'Local keys ready. Use npm run approve -- --local PAIRING_ID.'
    : 'Back up .wrangler/enroll and .wrangler/production.json securely before deploying.',
)
