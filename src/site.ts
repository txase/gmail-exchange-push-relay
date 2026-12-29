// Wrangler substitutes the configured DNS name at build time. Neither a
// request header nor a query parameter can choose the authentication origin.
declare const __RELAY_HOST__: string
export const hostname = typeof __RELAY_HOST__ === 'undefined' ? 'relay.example.com' : __RELAY_HOST__
export const site = 'https://' + hostname
