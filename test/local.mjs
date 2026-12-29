import assert from 'node:assert/strict'
import { google, mockKey } from './google.mjs'
import { binary } from './binary.mjs'
import { files } from './files.mjs'
// Always start an isolated local Wrangler. Never read an existing Cloudflare login.
import { spawn } from 'node:child_process'
import { authorize } from './owner.mjs'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { run } from './probe.mjs'

for (const fixture of ['transition', 'draft-mime', 'delivery']) {
  const child = spawn(process.execPath, ['test/' + fixture + '.mjs'], { stdio: 'inherit' })
  assert.equal((await once(child, 'exit'))[0], 0, fixture + ' test failed')
}
const server = createServer()
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const { port } = server.address()
await new Promise((ok) => server.close(ok))
const origin = 'http://localhost:' + port
const tmp = await mkdtemp(resolve('.lab-'))
const enroll = randomBytes(32).toString('base64url')
const token = {
  APPROVE_HASH: createHash('sha256').update(enroll).digest('hex'),
  VAULT_KEY: randomBytes(32).toString('base64url'),
  DEVICE_KEY: randomBytes(32).toString('base64url'),
}
const localConfig = tmp + '.jsonc'
const wrangler = JSON.parse(await readFile('wrangler.jsonc', 'utf8'))
// The combined suite exercises several phones and owners on one loopback IP.
wrangler.ratelimits[0].simple.limit = 320
delete wrangler.routes
delete wrangler.account_id
wrangler.main = 'test/google-worker.ts'
wrangler.vars = { MOCK_JWK: mockKey }
await writeFile(localConfig, JSON.stringify(wrangler))
const config = resolve(tmp, '.dev.vars')
await writeFile(
  config,
  Object.entries(token)
    .map(([k, v]) => k + '=' + v)
    .join('\n'),
  { mode: 0o600 },
)
const env = {
  ...process.env,
  HOME: tmp,
  XDG_CONFIG_HOME: tmp,
  XDG_CACHE_HOME: tmp,
  WRANGLER_HIDE_BANNER: 'true',
  WRANGLER_SEND_METRICS: 'false',
  WRANGLER_CHECK_UPDATE: 'false',
  WRANGLER_LOG_PATH: resolve(tmp, 'logs'),
  CI: 'true',
}
for (const k of Object.keys(env)) if (/^(CLOUDFLARE_|CF_|WRANGLER_API|LAB_TOKEN$)/.test(k)) delete env[k]
const child = spawn(
  process.execPath,
  [
    'node_modules/wrangler/wrangler-dist/cli.js',
    'dev',
    '--local',
    '--config',
    localConfig,
    '--ip',
    '127.0.0.1',
    '--port',
    String(port),
    '--inspector-port',
    '0',
    '--no-show-interactive-dev-session',
    '--env-file',
    config,
    '--persist-to',
    resolve(tmp, 'state'),
    '--log-level',
    'warn',
  ],
  { stdio: ['ignore', 'inherit', 'inherit'], env, detached: true },
)
const ended = once(child, 'exit')
const stop = (signal) => {
  try {
    process.kill(-child.pid, signal)
  } catch {}
}
process.once('SIGINT', () => stop('SIGTERM'))
process.once('SIGTERM', () => stop('SIGTERM'))
try {
  for (let i = 0; ; i++) {
    if (i > 200 || child.exitCode !== null) throw Error('Local Wrangler did not start')
    const r = await fetch(origin + '/api/status', { signal: AbortSignal.timeout(1000) }).catch(() => null)
    if (r?.status === 401) break
    await delay(150)
  }
  Object.assign(token, await authorize(origin, enroll))
  await run(origin, token, process.argv.slice(2), 'local')
  await files(origin, token, true)
  await binary(origin, token)
  await google(origin, token)
} finally {
  if (child.exitCode === null && !child.signalCode) child.kill('SIGINT')
  const timeout = setTimeout(() => stop('SIGKILL'), 3000)
  await ended
  clearTimeout(timeout)
  await rm(localConfig)
  await rm(tmp, { recursive: true, force: true })
}
