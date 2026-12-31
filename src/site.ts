// Wrangler substitutes the configured DNS name at build time. Neither a
// request header nor a query parameter can choose the authentication origin.
declare const __RELAY_HOST__: string
// Every deployment pins a host. Only a build without one is a local
// development build, which may also answer on a loopback address.
export const local = typeof __RELAY_HOST__ === 'undefined'
export const hostname = local ? 'relay.example.com' : __RELAY_HOST__
export const site = 'https://' + hostname
