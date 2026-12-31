import { Buffer } from 'node:buffer'
import { gmailRequest, TooLarge } from './google.ts'
import type { Source } from './codec.ts'

export const MiB = 1024 * 1024
export const uploadLimit = 35 * MiB // Gmail API message/rfc822 media, headers included
export const downloadLimit = 50 * MiB
export const envelopeLimit = uploadLimit + 65536

// Only the mailbox object buffers a submission. It must check the entire
// envelope and compute the normalized MIME fingerprint before writing to
// Gmail. Preserve zero-copy views into one allocation for the body.
export async function envelope(req: Request, maximum: number) {
  const header = req.headers.get('Content-Length')
  const known = header !== null
  const size = known ? Number(header) : maximum
  if (!Number.isSafeInteger(size) || size < 0 || size > maximum) throw new TooLarge()
  let bytes = Buffer.alloc(known ? size : Math.min(65536, maximum))
  let used = 0
  if (req.body) {
    for await (const piece of req.body.values()) {
      if (used + piece.length > size) throw new TooLarge()
      if (used + piece.length > bytes.length) {
        const larger = Buffer.alloc(size)
        larger.set(bytes.subarray(0, used))
        bytes = larger
      }
      bytes.set(piece, used)
      used += piece.length
    }
  }
  if (known && used !== size) throw Error('Incomplete request')
  return bytes.subarray(0, used)
}

// Only request one field. Accept compact or pretty-printed Gmail JSON
// and padded or unpadded base64url. Neither JSON nor binary is accumulated
// across blocks. A corrupt or incomplete response must abort the transfer.
const block = 65536
function invalid(): never {
  throw Error('Invalid Gmail transfer')
}
export async function* decodeField(
  stream: ReadableStream<Uint8Array>,
  field: 'raw' | 'data',
  maximum: number,
  expected?: number,
) {
  const prefix = new RegExp('^[ \\t\\r\\n]*\\{\\s*"' + field + '"\\s*:\\s*"')
  let head = '',
    tail = '',
    pending = '',
    total = 0
  let started = false,
    ended = false
  function decode(text: string, last: boolean) {
    if (!/^[a-zA-Z0-9_-]*$/.test(text)) invalid()
    const decoded = Buffer.from(text, 'base64url')
    if (last && decoded.toString('base64url') !== text) invalid()
    total += decoded.length
    if (total > maximum) throw new TooLarge()
    if (field === 'raw' && decoded.includes(0)) invalid()
    return decoded
  }
  for await (const chunk of stream.values()) {
    for (let pos = 0; pos < chunk.length; pos += block) {
      let text = Buffer.from(
        chunk.buffer,
        chunk.byteOffset + pos,
        Math.min(block, chunk.length - pos),
      ).toString('latin1')
      if (!started) {
        head += text
        const match = prefix.exec(head)
        if (!match) {
          if (head.length > 256) invalid()
          continue
        }
        if (match[0].length > 256) invalid()
        started = true
        text = head.slice(match[0].length)
        head = ''
      }
      if (!ended) {
        const end = text.search(/[^a-zA-Z0-9_-]/)
        pending += end < 0 ? text : text.slice(0, end)
        if (pending.length > block) {
          yield decode(pending.slice(0, block), false)
          pending = pending.slice(block)
        }
        if (end < 0) continue
        ended = true
        text = text.slice(end)
      }
      tail += text
      if (tail.length > 256) invalid()
    }
  }
  const suffix = /^(={0,2})"[\t\r\n ]*\}[\t\r\n ]*$/.exec(tail.replace(/\\u003[dD]/g, '='))
  if (!started || !suffix || (suffix[1] && (pending.length + suffix[1].length) % 4)) invalid()
  const last = decode(pending, true)
  if ((expected !== undefined && total !== expected) || (field === 'raw' && !total)) invalid()
  if (last.length) yield last
}

export async function openField(
  token: string,
  resource: string,
  field: 'raw' | 'data',
  maximum: number,
  expected?: number,
) {
  const response = await gmailRequest(
    token,
    resource + (resource.includes('?') ? '&' : '?') + 'fields=' + field + '&prettyPrint=false',
    { large: true },
  )
  return decodeField(response, field, maximum, expected)
}

// The Gmail attachment endpoint returns a JSON object, even when Mail
// asks for a byte range. Discard bytes outside it without retaining them.
export function sliceSource(
  input: AsyncGenerator<Buffer>,
  start: number,
  length: number,
  unknownLength = false,
): Source {
  return {
    length,
    unknownLength,
    async *chunks() {
      let offset = 0
      // For ranges, hold the last output block until the complete Gmail
      // response has passed the length and JSON checks.
      let last: Buffer | undefined
      for await (const chunk of input) {
        const from = Math.max(0, start - offset)
        const to = Math.min(chunk.length, start + length - offset)
        if (to > from) {
          const part = chunk.subarray(from, to)
          if (offset + to === start + length) last = part
          else yield part
        }
        offset += chunk.length
      }
      if (last) yield last
    },
  }
}
