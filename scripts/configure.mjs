import { readFileSync } from 'node:fs'
import { deployment, writeConfig } from './deployment.mjs'

const [host, zone, account] = process.argv.slice(2)
if (process.argv.length !== 5)
  throw Error('Use npm run configure -- HOSTNAME ZONE ACCOUNT_ID or --workers-dev SUBDOMAIN ACCOUNT_ID')
const base = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'))
const config =
  host === '--workers-dev' ? deployment(base, zone, null, account) : deployment(base, host, zone, account)
console.log('Review wrangler.deploy.jsonc before deploying to ' + writeConfig(config))
