import { DurableObject } from 'cloudflare:workers'
import { decode } from '../src/codec.ts'
import { A, B, I, newState, type Message } from '../src/mail.ts'
import { envelope, envelopeLimit } from '../src/transfer.ts'
import { saveDraft, submit } from '../src/submit.ts'
import { gmailItems } from '../src/inbox.ts'

// The local worker forwards the incoming request stream to this object.
// The test service intercepts all Gmail traffic outside the isolate.
export class TransferTest extends DurableObject {
  async fetch(req: Request) {
    const ctx = {
      store: this.ctx.storage,
      device: 'phone',
      email: 'user@example.org',
      active: () => true,
      token: async () => 'transfer',
    }
    const url = new URL(req.url)
    const msg: Message = {
      id: '2:10',
      folder: '2',
      label: 'INBOX',
      remote: 'msg',
      created: 10,
      rev: 10,
      subject: '',
      body: '',
      file: 'none',
      read: false,
      date: '2026-01-01T00:00:00Z',
    }
    if (req.method === 'POST') {
      const n = decode(await envelope(req, envelopeLimit), 65536)
      if (n.name === 'Add' || n.name === 'Change') {
        const prior = n.name === 'Change' ? { ...msg, remote: 'before', draft: 'd1' } : undefined
        const draft = await saveDraft(ctx, n, prior)
        return Response.json({ replayed: draft.replayed })
      }
      try {
        const result = await submit(ctx, n, msg)
        return Response.json(result)
      } catch (error) {
        return new Response((error as Error).message, { status: 400 })
      }
    }
    const mime = url.pathname.endsWith('/mime')
    const { folder, id } = msg
    const state = {
      ...newState(),
      mailbox: ctx.email,
      messages: [msg],
    }
    const op = mime
      ? I(
          'Fetch',
          A('CollectionId', folder),
          A('ServerId', id),
          I('Options', A('MIMESupport', 2), B('BodyPreference', B('Type', 4))),
        )
      : I('Fetch', B('FileReference', 'g2.10-0'))
    const reply = await gmailItems(I('ItemOperations', op), state, url.searchParams.has('multi'), ctx.token)
    return new Response(reply.data, { headers: { 'Content-Type': reply.type } })
  }
}
