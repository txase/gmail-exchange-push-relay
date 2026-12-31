import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { deployment, productionOrigin } from '../scripts/deployment.mjs'

const tmp = mkdtempSync(join(tmpdir(), 'relay-test-'))
const read = (path) => readFileSync(join(tmp, path), 'utf8')
function run(script, args = [], status = 0) {
  const result = spawnSync(process.execPath, [resolve('scripts', script + '.mjs'), ...args], {
    cwd: tmp,
    encoding: 'utf8',
  })
  assert.equal(result.status, status, result.stderr)
}

try {
  const host = 'inbox.sub.example.org'
  const zone = 'example.org'
  const account = 'a'.repeat(32)
  copyFileSync('wrangler.jsonc', join(tmp, 'wrangler.jsonc'))
  const base = JSON.parse(read('wrangler.jsonc'))
  assert(!base.account_id && !base.routes && !base.workers_dev)
  // Overriding the Host header drops the port from the WebAuthn origin.
  assert.equal(base.dev.host, undefined)
  assert.equal(base.dev.ip, '127.0.0.1')
  for (const invalid of [
    'inbox.badexample.org',
    'https://example.org',
    'inbox.example.org/path',
    'a;b.example.org',
  ])
    assert.throws(() => deployment(base, invalid, zone, account))
  assert.throws(() => deployment(base, host, zone, 'not-an-account'))
  const hosted = deployment(base, 'free-01', null, account)
  assert(hosted.workers_dev && !hosted.routes && !hosted.preview_urls)
  assert.equal(productionOrigin(hosted), 'https://mail-relay.free-01.workers.dev')
  for (const subdomain of ['', 'free.workers.dev', '.com', '-relay', 'x/y', 'x'.repeat(64)]) {
    assert.throws(() => deployment(base, subdomain, null, account))
  }
  assert.throws(() => deployment(base, 'test.private.workers.dev', 'private.workers.dev', account))
  for (const patch of [
    { name: 'changed' },
    { routes: [{ pattern: host }] },
    { route: host },
    { workers_dev: false },
    { define: { __RELAY_HOST__: JSON.stringify('other.free-01.workers.dev') } },
    { define: { __RELAY_HOST__: JSON.stringify('mail-relay.free-01.workers.dev.other.com') } },
  ])
    assert.throws(() => productionOrigin({ ...hosted, ...patch }))
  run('initialize', [], 1)
  const args = [host, zone, account]
  run('configure', args)
  run('configure', args, 1)
  const config = JSON.parse(read('wrangler.deploy.jsonc'))
  assert.deepEqual(config.routes, [{ pattern: host, custom_domain: true, zone_name: zone }])
  assert.deepEqual(config.migrations, base.migrations)
  assert.equal(config.account_id, account)
  const built = async (define) => {
    const [{ text }] = (
      await build({ entryPoints: ['src/site.ts'], bundle: true, write: false, format: 'esm', define })
    ).outputFiles
    return import('data:text/javascript,' + encodeURIComponent(text))
  }
  const { site, local } = await built(config.define)
  assert.equal(site, 'https://' + host)
  // Only a build with no pinned host, as in local development, accepts loopback.
  assert.equal(local, false)
  assert.equal((await built({})).local, true)
  run('initialize', ['--local'])
  run('initialize', ['--local'])
  run('initialize')
  const keys = JSON.parse(read('.wrangler/production.json'))
  run('initialize', [], 1)
  assert.deepEqual(JSON.parse(read('.wrangler/production.json')), keys)
  assert.notEqual(read('.wrangler/local-enroll'), read('.wrangler/enroll'))
  for (const key of ['APPROVE_HASH', 'DEVICE_KEY', 'VAULT_KEY']) {
    assert.equal(keys[key].length, key === 'APPROVE_HASH' ? 64 : 43)
    assert(!read('.dev.vars').includes(keys[key]))
  }
  if (process.platform !== 'win32')
    for (const path of [
      '.wrangler/enroll',
      '.wrangler/production.json',
      '.wrangler/local-enroll',
      '.dev.vars',
    ])
      assert.equal(statSync(join(tmp, path)).mode & 0o077, 0)
  console.log('PASS custom hostname, isolated keys, safe initialization and local configuration')
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
