import { readFileSync, writeFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

export const configPath = 'wrangler.deploy.jsonc'
const worker = 'mail-relay'
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const dnsName = (value) =>
  typeof value === 'string' &&
  value.length <= 253 &&
  value.includes('.') &&
  value.split('.').every((part) => label.test(part)) &&
  /[a-z]/.test(value.split('.').at(-1))

export function deployment(base, hostname, zone, account) {
  const hosted = zone === null
  if (hosted) {
    if (typeof hostname !== 'string' || !label.test(hostname))
      throw Error('Use the single subdomain label assigned to the account by Cloudflare.')
    hostname = worker + '.' + hostname + '.workers.dev'
  } else if (
    !dnsName(hostname) ||
    !dnsName(zone) ||
    !hostname.endsWith('.' + zone) ||
    hostname.endsWith('.workers.dev')
  ) {
    throw Error('Use a DNS hostname under your Cloudflare zone, in lowercase, without a scheme or path.')
  }
  if (typeof account !== 'string' || !/^[0-9a-f]{32}$/.test(account))
    throw Error('Supply a 32-character Cloudflare account ID.')
  return {
    ...base,
    name: worker,
    account_id: account,
    workers_dev: hosted,
    ...(hosted ? {} : { routes: [{ pattern: hostname, custom_domain: true, zone_name: zone }] }),
    define: { __RELAY_HOST__: JSON.stringify(hostname) },
  }
}

export function productionOrigin(config = JSON.parse(readFileSync(configPath, 'utf8'))) {
  const route = config.routes?.[0]
  const host = JSON.parse(config.define?.__RELAY_HOST__ ?? 'null')
  const hosted = config.workers_dev === true
  const expected = hosted
    ? deployment({}, host?.split('.')[1], null, config.account_id)
    : deployment({}, route?.pattern, route?.zone_name, config.account_id)
  if (
    config.name !== worker ||
    config.route !== undefined ||
    config.workers_dev !== expected.workers_dev ||
    !isDeepStrictEqual(config.routes, expected.routes) ||
    config.define.__RELAY_HOST__ !== expected.define.__RELAY_HOST__
  )
    throw Error('The deployed route and the pinned hostname must match.')
  return 'https://' + host
}

export function writeConfig(config) {
  const origin = productionOrigin(config)
  writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  return origin
}
