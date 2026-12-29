// Runs only as the test entry for native-google.mjs.

import { connect, exchange, watch, gmail } from '../src/google.ts'
import { snapshot } from '../src/inbox.ts'
export default {
  async fetch() {
    const client = { client: 'fixture', secret: 'test-only', project: 'relay-fixture', push: true }
    const a = await connect(client, 'synthetic/abc+def=', 'verifier')
    const token = await exchange(a.grant, a.grant)
    const expires = await watch(token.access_token, client.project)
    const list = await snapshot(token.access_token)
    const check = async (fn: () => Promise<unknown>) => {
      try {
        await fn()
        return false
      } catch (e) {
        return e instanceof Error && e.message.includes('unexpected redirect')
      }
    }
    return Response.json({
      account: a.grant.email,
      watch: expires > Date.now(),
      list: list.ids,
      unread: [...list.unread],
      noTokenRedirect: await check(() => exchange(client, { code: 'redirect', verifier: 'verifier' })),
      noDataRedirect: await check(() => gmail(token.access_token, 'redirect')),
    })
  },
}
