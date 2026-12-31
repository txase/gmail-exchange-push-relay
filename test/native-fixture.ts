// Runs only as the test entry for native-google.mjs.

export { TransferTest } from './transfer-fixture.ts'
import { DurableObject } from 'cloudflare:workers'
import { connect, exchange, watch, gmail } from '../src/google.ts'
import { snapshot } from '../src/inbox.ts'
import { C, blockSubmission, pruneReceipts, submit } from '../src/submit.ts'

// Exercise workerd's ordered KV iterator, including a deleted cursor key.
export class ReceiptTest extends DurableObject {
  async fetch() {
    const store = this.ctx.storage
    const kv = store.kv
    const ctx = {
      store,
      active: () => true,
      device: 'phone',
      email: 'user@example.org',
      token: async () => 'first',
    }
    const now = Date.now()
    const expired = { at: now - 31 * 86400000, fingerprint: 'old' }
    const fresh = { at: now, fingerprint: 'recent' }
    const count = (prefix: string) => [...kv.list({ prefix })].length
    const cutoff = now - 30 * 86400000
    kv.put('out:pending', { at: cutoff, fingerprint: 'pending' })
    kv.put('out:draft', { at: cutoff, fingerprint: 'saved', done: true, draft: 'd', message: 'm' })
    pruneReceipts(kv, now)
    const protectedAtCutoff = count('out:')
    pruneReceipts(kv, now + 1)
    const expiredAfterCutoff = count('out:')
    // A full, recent first page used to shield every expired key after it.
    for (let i = 0; i < 256; i++) kv.put('out:00000000' + i, fresh)
    const tail = 'out:00000001'
    for (let i = 0; i < 130; i++) kv.put(tail + i, expired)
    kv.put('other', expired)
    const send = (i: number) =>
      submit(
        ctx,
        C('SendMail', C('ClientId', 'id-' + i), C('MIME', 'To: user@example.org\r\n\r\nTest')),
        undefined,
      )
    for (let i = 0; i < 4; i++) await send(i)
    const before = count(tail)
    await send(4)
    const middle = count(tail)
    for (let i = 5; i < 9; i++) await send(i)
    const after = count(tail)
    // An expired receipt behind the cursor must be reached on the next pass,
    // even if the only new receipts are blocked attempts.
    kv.put('out:0000', expired)
    for (let i = 0; i < 10; i++) blockSubmission(ctx, C('SendMail', C('ClientId', 'blocked-' + i)))
    const { replayed } = await send(0)
    return Response.json({
      protectedAtCutoff,
      expiredAfterCutoff,
      before,
      middle,
      after,
      replayed,
      remaining: count('out:'),
      wrapped: !kv.get('out:0000'),
      unrelated: !!kv.get('other'),
    })
  }
}

export default {
  async fetch(req: Request, env: { TRANSFER: DurableObjectNamespace }) {
    if (new URL(req.url).pathname.startsWith('/large/')) {
      return env.TRANSFER.getByName('one').fetch(req.url, { method: req.method, body: req.body })
    }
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
