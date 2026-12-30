// Guided first install. Updates deliberately use a different command so that
// an empty checkout can never silently replace a live relay's encryption keys.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { isDeepStrictEqual } from 'node:util'
import { configPath, deployment, productionOrigin, writeConfig } from './deployment.mjs'

const readJSON = (file) => JSON.parse(readFileSync(file, 'utf8'))
const enroll = '.wrangler/enroll'
const keys = '.wrangler/production.json'
const cli = 'node_modules/wrangler/bin/wrangler.js'
const yes = (answer) => /^y(es)?$/i.test(answer)

async function prompt(message) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await terminal.question(message + ' ')).trim()
  } finally {
    terminal.close()
  }
}

function run(...args) {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit' })
  if (result.status !== 0) throw Error('Command failed. Check the output above and docs/deployment.md.')
}

// Never print Wrangler's JSON output or include token data in exceptions.
function wranglerJSON(...args) {
  const result = spawnSync(process.execPath, [cli, ...args, '--json'], { encoding: 'utf8' })
  if (result.status === 0) {
    try {
      return JSON.parse(result.stdout)
    } catch {
      throw Error('Unexpected Wrangler response. Run npm ci to install the pinned version.')
    }
  }
}

function cloudflare(token, request) {
  if (!token) throw Error('Unable to read Wrangler credentials. Run npx wrangler login.')
  return async (path, missing = []) => {
    const response = await request('https://api.cloudflare.com/client/v4/' + path, {
      headers: { Authorization: 'Bearer ' + token, 'User-Agent': 'MailRelay-Setup/1.0' },
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    })
    const data = await response.json()
    if (response.ok && data.success && data.result != null) return data.result
    if (response.status === 404 && data.errors?.length === 1 && missing.includes(data.errors[0].code))
      return null
    throw Error('Cloudflare lookup failed (HTTP ' + response.status + '). Check Wrangler access.')
  }
}

async function destination(base, account, api, ask) {
  const host = (
    await ask('Press Enter for free workers.dev, or enter an unused custom hostname.')
  ).toLowerCase()
  if (!host) {
    const info = await api('accounts/' + account + '/workers/subdomain', [10007])
    if (!info?.subdomain)
      throw Error(
        'Choose a workers.dev subdomain at https://dash.cloudflare.com/' +
          account +
          '/workers/subdomain then rerun npm run setup.',
      )
    return deployment(base, info.subdomain, null, account)
  }
  const zone = (
    await ask('Which Cloudflare zone contains this hostname (for example example.com)?')
  ).toLowerCase()
  const config = deployment(base, host, zone, account)
  const zones = await api('zones?name=' + zone + '&account.id=' + account)
  if (!zones.some((z) => z.name === zone && z.account?.id === account && z.status === 'active'))
    throw Error('No matching active zone in this account. Check the zone or use workers.dev.')
  return config
}

function checkLocal(config) {
  const saved = existsSync(configPath)
  if (saved && !isDeepStrictEqual(readJSON(configPath), config))
    throw Error('Existing deployment configuration differs. Use a separate checkout for a new relay.')
  if (!existsSync(enroll) && !existsSync(keys)) return false
  if (!saved || !existsSync(enroll) || !existsSync(keys))
    throw Error('Incomplete installation. Restore the matching configuration and both key files from backup.')
  const secret = readFileSync(enroll, 'utf8').trim()
  const { APPROVE_HASH, DEVICE_KEY, VAULT_KEY } = readJSON(keys)
  if (
    ![secret, DEVICE_KEY, VAULT_KEY].every((value) => /^[\w-]{43}$/.test(value)) ||
    createHash('sha256').update(secret).digest('hex') !== APPROVE_HASH
  )
    throw Error('Key files do not match. Restore them from the same backup.')
  return true
}

export async function setup({
  ask = prompt,
  log = console.log,
  json = wranglerJSON,
  exec = run,
  request = fetch,
} = {}) {
  const base = readJSON('wrangler.jsonc')
  let user = json('whoami')
  if (!user?.loggedIn) {
    log('Sign in to Cloudflare in the browser that Wrangler opens.')
    exec(cli, 'login')
    user = json('whoami')
  }
  const accounts = user?.accounts
  if (!accounts?.length) throw Error('No Cloudflare accounts available. Check npx wrangler whoami.')
  accounts.forEach(({ name, id }, i) => log(i + 1 + '. ' + name + ' (' + id + ')'))
  const choice = accounts.length === 1 ? 1 : Number(await ask('Choose an account number.'))
  const account = accounts[choice - 1]
  if (!account || !/^[0-9a-f]{32}$/.test(account.id)) throw Error('Invalid account selection.')
  const api = cloudflare(json('auth', 'token')?.token, request)
  const config = await destination(base, account.id, api, ask)
  const origin = productionOrigin(config)
  const available = async () => {
    const path = 'accounts/' + account.id + '/workers/workers/' + config.name
    if ((await api(path, [10007, 10090])) !== null)
      throw Error(
        'mail-relay already exists in this account. Nothing was deployed. See docs/deployment.md for updates or interrupted installs.',
      )
  }
  await available()
  const resume = checkLocal(config)
  log('Cloudflare account ' + account.name + ' (' + account.id + ')')
  log('New Worker at ' + origin + ' with two SQLite Durable Object classes.')
  if (!config.workers_dev)
    log('Wrangler will register this custom domain. Decline any DNS replacement prompts.')
  if (resume) log('Resuming with existing local keys.')
  log('Check Workers & Pages for Workers Free. This installer does not change plans.')
  if (!yes(await ask('Deploy to this account and hostname? [y/N]'))) return log('Cancelled.')
  if (!existsSync(configPath)) writeConfig(config)
  if (!resume) exec('scripts/initialize.mjs')
  log('Keep private backups of wrangler.deploy.jsonc, ' + enroll + ' and ' + keys + '.')
  const args = [cli, 'deploy', '--config', configPath, '--secrets-file', keys]
  exec(...args, '--dry-run')
  await available()
  exec(...args)
  log('Open ' + origin + ' and choose Create passkey. Only approve the ID shown on your own device.')
  log('To finish later, run npm run approve -- PAIRING_ID within 30 minutes of creating the passkey.')
  const code = await ask('Enter your public pairing ID, or press Enter to finish later.')
  if (!code) return
  if (!/^[0-9a-f]{20}$/i.test(code))
    throw Error('Expected the public 20-character pairing ID. Run npm run approve -- PAIRING_ID to retry.')
  exec('scripts/approve.mjs', code)
  log('Choose Check approval and sign in. Under Gmail, open setup and choose how many accounts to connect.')
}

if (import.meta.main) {
  try {
    if (!process.stdin.isTTY || !process.stdout.isTTY || process.env.CI)
      throw Error(
        'Run setup in an interactive terminal so you can review the destination and any DNS conflicts.',
      )
    await setup()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
