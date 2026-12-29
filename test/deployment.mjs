import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { deployment } from '../scripts/deployment.mjs'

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
  run('initialize', [], 1)
  const args = [host, zone, account]
  run('configure', args)
  run('configure', args, 1)
  const config = JSON.parse(read('wrangler.deploy.jsonc'))
  assert.deepEqual(config.routes, [{ pattern: host, custom_domain: true, zone_name: zone }])
  assert.deepEqual(config.migrations, base.migrations)
  assert.equal(config.account_id, account)
  const [{ text }] = (
    await build({
      entryPoints: ['src/site.ts'],
      bundle: true,
      write: false,
      format: 'esm',
      define: config.define,
    })
  ).outputFiles
  const { site } = await import('data:text/javascript,' + encodeURIComponent(text))
  assert.equal(site, 'https://' + host)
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
