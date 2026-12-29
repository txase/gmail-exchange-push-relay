import { readFileSync, writeFileSync } from 'node:fs'
import { deployment } from './deployment.mjs'

if (process.argv.length !== 5) throw Error('Usage: npm run configure -- HOSTNAME ZONE ACCOUNT_ID')
const base = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'))
const config = deployment(base, ...process.argv.slice(2))
writeFileSync('wrangler.deploy.jsonc', JSON.stringify(config, null, 2) + '\n', {
  mode: 0o600,
  flag: 'wx',
})
console.log('Review wrangler.deploy.jsonc before deploying to ' + config.routes[0].pattern)
