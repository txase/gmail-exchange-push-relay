import { hostname } from './site.ts'
import { Buffer } from 'node:buffer'
import type { Source } from './codec.ts'

// MIME base64 has lines of at most 76 characters. The file generator
// always supplies a multiple of 57 bytes except for the last chunk.
function lines(data: Buffer) {
  return data.toString('base64').replace(/.{1,76}/g, '$&\r\n')
}
export function base64(input: Source, fold = false): Source {
  return {
    length: 4 * Math.ceil(input.length / 3) + (fold ? 2 * Math.ceil(input.length / 57) : 0),
    *chunks() {
      for (const b of input.chunks()) yield Buffer.from(fold ? lines(b) : b.toString('base64'), 'ascii')
    },
  }
}
function subject(value: string) {
  // Fold on code point boundaries so an encoded word stays under 75 characters.
  const words: string[] = []
  let part = ''
  for (const c of value) {
    if (Buffer.byteLength(part + c) > 42) {
      words.push(part)
      part = ''
    }
    part += c
  }
  words.push(part)
  return words.map((s) => '=?UTF-8?B?' + Buffer.from(s).toString('base64') + '?=').join('\r\n ')
}

export function mimeMessage(
  mail: { id: string; date: string; subject: string; body: string },
  to: string,
  from: string,
  attachment?: { name: string; type: string; data: Source },
): Source {
  const id = mail.id.replace(':', '-')
  const boundary = '=_mail_relay_' + id
  const headers = [
    'From: ' + from,
    'To: ' + to,
    'Subject: ' + subject(mail.subject),
    'Date: ' + new Date(mail.date).toUTCString().replace('GMT', '+0000'),
    'Message-ID: <relay-' + id + '@' + hostname + '>',
    'MIME-Version: 1.0',
  ]
  if (attachment)
    headers.push('Content-Type: multipart/mixed; boundary="' + boundary + '"', '', '--' + boundary)
  headers.push(
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    lines(Buffer.from(mail.body.replace(/\r\n?|\n/g, '\r\n'))),
  )
  if (attachment)
    headers.push(
      '--' + boundary,
      'Content-Type: ' + attachment.type + '; name="' + attachment.name + '"',
      'Content-Disposition: attachment; filename="' + attachment.name + '"',
      'Content-Transfer-Encoding: base64',
      '',
      '',
    )
  const start = Buffer.from(headers.join('\r\n'))
  const file = attachment && base64(attachment.data, true)
  const end = Buffer.from(file ? '--' + boundary + '--\r\n' : '')
  return {
    length: start.length + (file?.length ?? 0) + end.length,
    *chunks() {
      yield start
      if (file) {
        yield* file.chunks()
        yield end
      }
    },
  }
}

export function prefix(src: Source, limit: number): Source {
  if (src.length <= limit) return src
  return {
    length: limit,
    *chunks() {
      let left = limit
      for (const chunk of src.chunks()) {
        yield chunk.subarray(0, left)
        left -= chunk.length
        if (left <= 0) break
      }
    },
  }
}
