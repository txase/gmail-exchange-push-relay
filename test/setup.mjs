import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setup } from '../scripts/setup.mjs'
import { configPath, productionOrigin } from '../scripts/deployment.mjs'

const root = process.cwd()
const account = 'e'.repeat(32)
const accounts = [
  { id: 'a'.repeat(32), name: 'Other' },
  { id: account, name: 'Personal' },
]
const token = 'mock-token'
const subdomain = 'owner-01'
const origin = 'https://mail-relay.' + subdomain + '.workers.dev'
const keypath = '.wrangler/production.json'
const readKeys = () => readFileSync(keypath, 'utf8')
const tmp = mkdtempSync(join(tmpdir(), 'setup-'))
process.chdir(tmp)
copyFileSync(join(root, 'wrangler.jsonc'), 'wrangler.jsonc')

async function simulate(
  answers,
  { login, single, conflict, refused, unregistered, interrupt, wrongZone } = {},
) {
  const commands = []
  const trace = []
  let lookups = 0,
    invite,
    temporary
  await setup({
    ask(prompt) {
      assert(answers.length, prompt)
      return answers.shift()
    },
    log(message) {
      assert(!message.includes(token))
      trace.push(message)
    },
    json(command, arg) {
      if (command === 'auth' && arg === 'token') return { token }
      assert.equal(command, 'whoami')
      if (login && !commands.length) return
      return { loggedIn: true, accounts: single ? accounts.slice(1) : accounts }
    },
    exec(...args) {
      assert(!args.includes(token))
      commands.push(args.join(' '))
      if (args[0] === 'scripts/initialize.mjs') execFileSync(process.execPath, [join(root, args[0])])
      else if (args[1] === 'deploy') {
        assert.equal(args[3], configPath)
        if (args.includes('--dry-run')) assert.equal(args[5], keypath)
        else {
          temporary = args[5]
          const { FIRST_OWNER, ...saved } = JSON.parse(readFileSync(temporary))
          assert.deepEqual(saved, JSON.parse(readKeys()))
          invite = FIRST_OWNER
        }
        assert(!trace.join('').includes(JSON.parse(readKeys()).VAULT_KEY))
        assert.equal(
          trace.some((message) => message.includes(productionOrigin())),
          true,
        )
        if (interrupt) throw Error('dry run interrupted')
      } else assert.equal(args[1], 'login')
    },
    async request(input, opts) {
      const url = new URL(input)
      assert.equal(url.origin, 'https://api.cloudflare.com')
      assert.equal(opts.redirect, 'error')
      assert.equal(opts.method, undefined)
      assert.equal(opts.headers.Authorization, 'Bearer ' + token)
      const response = (result) => Response.json({ success: true, result })
      const absent = () => Response.json({ success: false, errors: [{ code: 10007 }] }, { status: 404 })
      if (url.pathname === '/client/v4/zones') {
        assert.equal(url.searchParams.get('account.id'), account)
        assert.equal(url.searchParams.get('name'), 'example.org')
        return response([
          { name: 'example.org', status: 'active', account: { id: wrongZone ? accounts[0].id : account } },
        ])
      }
      const base = '/client/v4/accounts/' + account + '/workers/'
      if (url.pathname === base + 'subdomain') return unregistered ? absent() : response({ subdomain })
      assert.equal(url.pathname, base + 'workers/mail-relay')
      if (refused) return Response.json({ errors: [{ code: 10000 }] }, { status: 403 })
      return ++lookups === conflict ? response({ name: 'mail-relay' }) : absent()
    },
  })
  if (temporary) {
    const link = trace.find((s) => s.startsWith(origin + '/#setup='))
    const code = new URL(link).hash.slice(7)
    assert.match(code, /^[\w-]{43}$/)
    const [expiry, digest] = invite.split('.')
    assert(Number(expiry) > Date.now() && Number(expiry) <= Date.now() + 1800000)
    assert.equal(createHash('sha256').update(code).digest('hex'), digest)
    assert(!existsSync(temporary))
    assert(!trace.join('').includes(readFileSync('.wrangler/enroll', 'utf8')))
    assert(!commands.join('').includes(code))
  }
  assert.equal(answers.length, 0)
  return commands
}

try {
  await assert.rejects(simulate(['3']), /Invalid account/)
  await assert.rejects(simulate(['2', ''], { refused: true }), /HTTP 403/)
  await assert.rejects(simulate(['2', ''], { unregistered: true }), /workers.dev subdomain/)
  await assert.rejects(simulate(['2', ''], { conflict: 1 }), /already exists/)
  const custom = ['2', 'relay.example.org', 'example.org']
  await assert.rejects(simulate([...custom], { wrongZone: true }), /active zone/)
  assert.deepEqual(await simulate([...custom, 'no']), [])
  assert(!existsSync(configPath) && !existsSync(keypath))
  await assert.rejects(simulate(['2', '', 'yes'], { interrupt: true }), /dry run interrupted/)
  const saved = readKeys()
  assert.equal(productionOrigin(), origin)
  await assert.rejects(simulate([...custom]), /configuration differs/)
  await assert.rejects(simulate(['2', '', 'y'], { conflict: 2 }), /already exists/)
  const commands = await simulate(['', 'y'], { login: true, single: true })
  assert.match(commands[0], / login$/)
  assert.match(commands[1], / deploy .* --dry-run$/)
  assert.match(commands[2], / deploy .* --secrets-file .*install-/)
  assert.equal(saved, readKeys())
  assert.equal(commands.length, 3)
  console.log('PASS guided login, account selection, cancellation, conflicts, retries and pairing')
} finally {
  process.chdir(root)
  rmSync(tmp, { recursive: true, force: true })
}
