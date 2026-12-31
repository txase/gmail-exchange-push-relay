import { Buffer } from 'node:buffer'
import { gmail, gmailRequest, readJson } from './google.ts'
import { uploadLimit, MiB } from './transfer.ts'

export type Payload = { length: number; chunks: () => Generator<Buffer> }

// Compose the normalized headers and original body without copying the
// attachment. Receipts hash the same bytes that the upload will read.
export function join(...parts: (Buffer | Payload)[]): Payload {
  return {
    length: parts.reduce((n, p) => n + p.length, 0),
    *chunks() {
      for (const part of parts) {
        if ('chunks' in part) yield* part.chunks()
        else for (let i = 0; i < part.length; i += 65536) yield part.subarray(i, i + 65536)
      }
    },
  }
}

// RFC 2045 lines. Keep line breaks independent of input chunk boundaries.
export function encodedLines(input: Payload): Payload {
  const chars = 4 * Math.ceil(input.length / 3)
  const size = 57 * 1024
  return {
    length: chars + 2 * Math.ceil(chars / 76),
    *chunks() {
      const block = Buffer.alloc(size)
      let used = 0
      function flush() {
        const text = block.toString('base64', 0, used)
        used = 0
        return Buffer.from(text.replace(/.{1,76}/g, '$&\r\n'), 'ascii')
      }
      for (const b of input.chunks()) {
        let offset = 0
        while (offset < b.length) {
          const n = Math.min(size - used, b.length - offset)
          block.set(b.subarray(offset, offset + n), used)
          offset += n
          used += n
          if (used === size) yield flush()
        }
      }
      if (used) yield flush()
    },
  }
}

export async function upload<T>(token: string, path: string, raw: Payload, threadId?: string): Promise<T> {
  const draft = path.startsWith('drafts')
  const method = path.startsWith('drafts/') ? 'PUT' : undefined
  if (raw.length > uploadLimit) throw Error('Message exceeds Gmail media limit')
  // Keep the established small-message path for short mail and autosaves.
  if (raw.length <= 256 * 1024) {
    const message = { raw: Buffer.concat([...raw.chunks()]).toString('base64url'), threadId }
    return gmail<T>(token, path, draft ? { message } : message, MiB, method)
  }
  let body = raw,
    mediaType = 'message/rfc822'
  if (threadId) {
    // Replies also need Gmail's thread metadata.
    const boundary = 'upload-' + crypto.randomUUID()
    mediaType = 'multipart/related; boundary=' + boundary
    body = join(
      Buffer.from(
        '--' +
          boundary +
          '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
          JSON.stringify({ threadId }) +
          '\r\n--' +
          boundary +
          '\r\nContent-Type: message/rfc822\r\n\r\n',
      ),
      raw,
      Buffer.from('\r\n--' + boundary + '--\r\n'),
    )
  }
  const stream = new FixedLengthStream(body.length)
  const writer = stream.writable.getWriter()
  async function pump() {
    try {
      for (const bytes of body.chunks()) await writer.write(bytes)
      await writer.close()
    } catch {
      await writer.abort().catch(() => {})
      throw Error('Upload interrupted')
    }
  }
  const written = pump()
  // A failed transfer, including a lost response after Gmail accepted
  // the message, must never trigger a second submission here.
  written.catch(() => {})
  try {
    const response = await gmailRequest(token, path + '&uploadType=' + (threadId ? 'multipart' : 'media'), {
      method: method ?? 'POST',
      mediaType,
      body: stream.readable,
      large: true,
    })
    await written
    return await readJson<T>(response, MiB)
  } catch (error) {
    void writer.abort().catch(() => {})
    throw error
  }
}
