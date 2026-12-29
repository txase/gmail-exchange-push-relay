import { readFileSync } from 'node:fs'

const dnsName = (value) =>
  typeof value === 'string' &&
  value.length <= 253 &&
  value.includes('.') &&
  value.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
  /[a-z]/.test(value.split('.').at(-1))

export function deployment(base, hostname, zone, account) {
  if (!dnsName(hostname) || !dnsName(zone) || !hostname.endsWith('.' + zone))
    throw Error('Use a DNS hostname under your Cloudflare zone, in lowercase, without a scheme or path.')
  if (typeof account !== 'string' || !/^[0-9a-f]{32}$/.test(account))
    throw Error('Supply a 32-character Cloudflare account ID.')
  return {
    ...base,
    name: 'mail-relay',
    account_id: account,
    routes: [{ pattern: hostname, custom_domain: true, zone_name: zone }],
    define: { __RELAY_HOST__: JSON.stringify(hostname) },
  }
}

export function productionOrigin() {
  const config = JSON.parse(readFileSync('wrangler.deploy.jsonc', 'utf8'))
  const route = config.routes?.[0]
  const expected = deployment({}, route?.pattern, route?.zone_name, config.account_id)
  if (
    config.routes.length !== 1 ||
    !route.custom_domain ||
    config.define?.__RELAY_HOST__ !== expected.define.__RELAY_HOST__
  )
    throw Error('The deployed route and the pinned hostname must match.')
  return 'https://' + route.pattern
}
