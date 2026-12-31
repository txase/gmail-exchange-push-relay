import { Buffer } from 'node:buffer'
import { tags } from './tags.ts'

export const wbxml = 'application/vnd.ms-sync.wbxml'
export const multipart = 'application/vnd.ms-sync.multipart'
export type Source = {
  length: number
  unknownLength?: boolean
  chunks: () => Generator<Buffer> | AsyncGenerator<Buffer>
}
export type Tag = {
  opaque?: Buffer
  source?: Source
  page: number
  name: string
  value: string
  children: Tag[]
}
export const page =
  (page: number) =>
  (name: string, ...content: (string | number | Tag | undefined)[]): Tag => ({
    page,
    name,
    value: content.filter((x) => typeof x === 'string' || typeof x === 'number').join(''),
    children: content.filter((x): x is Tag => !!x && typeof x === 'object'),
  })
export function all(n: Tag | undefined, name: string) {
  return n?.children.filter((c) => c.name === name) ?? []
}
export function sub(n: Tag | undefined, name: string) {
  return n?.children.find((c) => c.name === name)
}
export function get(n: Tag | undefined, name: string, fallback = '') {
  return sub(n, name)?.value ?? fallback
}

function serialize(root: Tag) {
  let current = 0
  const pieces: (Buffer | Source)[] = []
  let tokens = [3, 1, 106, 0]
  function visit(n: Tag) {
    if (n.page !== current) {
      current = n.page
      tokens.push(0, current)
    }
    const ix = tags[current].indexOf(n.name)
    if (ix < 0 || ix > 58 || n.name === '-') throw Error('Invalid response tag ' + n.name)
    const content = n.opaque || n.source || n.value.length > 0 || n.children.length > 0
    tokens.push(ix + 5 + (content ? 64 : 0))
    if (!content) return
    if (n.opaque) {
      const bytes = [n.opaque.length & 127]
      for (let len = n.opaque.length >>> 7; len; len >>>= 7) bytes.unshift(128 | (len & 127))
      tokens.push(195, ...bytes)
      pieces.push(Buffer.from(tokens), n.opaque)
      tokens = []
    } else if (n.value || n.source) {
      tokens.push(3)
      pieces.push(Buffer.from(tokens), n.source ?? Buffer.from(n.value))
      tokens = [0]
    }
    n.children.forEach(visit)
    tokens.push(1)
  }
  visit(root)
  pieces.push(Buffer.from(tokens))
  return pieces
}

export function decode(input: Uint8Array, fieldBudget = Infinity): Tag {
  const data = Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  let i = 0,
    current = 0,
    count = 0
  function invalid(): never {
    throw Error('Invalid WBXML')
  }
  function take() {
    if (i >= data.length) invalid()
    return data[i++]
  }
  function number() {
    let v = 0
    for (let j = 0; j < 5; j++) {
      const n = take()
      v = v * 128 + (n & 127)
      if (n < 128) return v
    }
    return invalid()
  }
  if (take() !== 3 || number() !== 1 || number() !== 106 || number() !== 0) invalid()
  function read(depth: number): Tag {
    if (depth > 30 || ++count > 3500) invalid()
    let token = take()
    while (token === 0) {
      current = take()
      token = take()
    }
    const name = tags[current]?.[(token & 63) - 5]
    if (!name || name === '-' || token >= 128) invalid()
    const n = page(current)(name)
    if (token & 64) {
      while (data[i] !== 1) {
        if (data[i] === 3) {
          const end = data.indexOf(0, ++i)
          if (end < 0) invalid()
          // Keep large inline MIME as a view, just like OPAQUE. Bound
          // unrelated strings before decoding or expanding them.
          if ((name === 'MIME' || name === 'Data') && end - i > 8192 && fieldBudget !== Infinity) {
            if (n.opaque || n.value) invalid()
            n.opaque = data.subarray(i, end)
          } else {
            if (n.opaque || (fieldBudget -= end - i) < 0) invalid()
            n.value += data.toString('utf8', i, end)
          }
          i = end + 1
        } else if (data[i] === 195) {
          i++
          const len = number()
          if (i + len > data.length) invalid()
          if (n.name === 'MIME' || n.name === 'Data') {
            if (n.opaque || n.value) invalid()
            n.opaque = data.subarray(i, i + len)
          } else {
            if ((fieldBudget -= len) < 0) invalid()
            n.value += data.toString('base64', i, i + len)
          }
          i += len
        } else n.children.push(read(depth + 1))
      }
      i++
    }
    return n
  }
  const root = read(0)
  if (i !== data.length) invalid()
  return root
}

// Ordinary protocol messages and the independent test client.
export function encode(root: Tag) {
  const pieces = serialize(root)
  if (!pieces.every(Buffer.isBuffer)) throw Error('Use wire() for streamed data')
  return Buffer.concat(pieces)
}

// Keep generated file content out of the WBXML tree. This also permits
// large MIME bodies to respect both client truncation and backpressure.
export function wire(root: Tag, attachments?: Source[]) {
  const pieces = serialize(root)
  if (!attachments && pieces.every(Buffer.isBuffer)) return Buffer.concat(pieces)
  const variable = pieces.some((p) => 'chunks' in p && p.unknownLength)
  if (variable && attachments) throw Error('Multipart needs exact lengths')
  // MS-ASCMD multipart directory, with the document at index zero.
  if (attachments) {
    const xmlLength = pieces.reduce((n, p) => n + p.length, 0)
    const directory = Buffer.alloc(4 + 8 * (1 + attachments.length))
    directory.writeUInt32LE(1 + attachments.length)
    let offset = directory.length
    ;[xmlLength, ...attachments.map((a) => a.length)].forEach((n, i) => {
      directory.writeUInt32LE(offset, 4 + 8 * i)
      directory.writeUInt32LE(n, 8 + 8 * i)
      offset += n
    })
    pieces.unshift(directory)
    pieces.push(...attachments)
  }
  const length = pieces.reduce((n, p) => n + p.length, 0)
  const { readable, writable } = variable
    ? new TransformStream<Uint8Array, Uint8Array>()
    : new FixedLengthStream(length)
  const writer = writable.getWriter()
  async function pump() {
    try {
      // Group short tags into one write for each contiguous section.
      let batch: Buffer[] = []
      for (const part of pieces) {
        if (!('chunks' in part)) {
          batch.push(part)
          continue
        }
        if (batch.length) {
          await writer.write(Buffer.concat(batch))
          batch = []
        }
        for await (const chunk of part.chunks()) await writer.write(chunk)
      }
      if (batch.length) await writer.write(Buffer.concat(batch))
      await writer.close()
    } catch {
      await writer.abort(new Error('Incomplete mail transfer')).catch(() => {})
    }
  }
  void pump()
  return readable
}

const codes: Record<number, string> = {
  0: 'Sync',
  1: 'SendMail',
  2: 'SmartForward',
  3: 'SmartReply',
  16: 'Search',
  9: 'FolderSync',
  13: 'MoveItems',
  14: 'GetItemEstimate',
  17: 'Settings',
  18: 'Ping',
  19: 'ItemOperations',
  20: 'Provision',
  23: 'Find',
}
// Mail sends Find even on a 16.0 account. Accept it without advertising
// 16.1 or changing the other commands a client negotiates.
export const commands = Object.values(codes).filter((cmd) => cmd !== 'Find')
export const acceptedCommands = Object.values(codes)
// Recognize these compact requests for diagnostics without advertising support.
const diagnosticCodes: Record<number, string> = { 21: 'ResolveRecipients' }
export function query(url: URL) {
  const params = new URLSearchParams()
  url.searchParams.forEach((v, k) => params.set(k.toLowerCase(), v))
  if (params.has('cmd'))
    return {
      cmd: params.get('cmd')!,
      id: params.get('deviceid') || '',
      user: params.get('user'),
      multi: false,
    }
  const buf = Buffer.from(decodeURIComponent(url.search.slice(1)), 'base64')
  let i = 4
  function field() {
    const length = buf.readUInt8(i++),
      start = i
    i += length
    if (i > buf.length) throw Error('Bad query')
    return buf.subarray(start, i)
  }
  const id = field().toString()
  field()
  field()
  let user = ''
  let multi = false
  while (i < buf.length) {
    const tag = buf[i++],
      v = field()
    if (tag === 8) user = v.toString()
    if (tag === 7) multi = !!(v[0] & 2)
  }
  return { cmd: codes[buf[1]] ?? diagnosticCodes[buf[1]], id, multi, user, version: buf[0] }
}
