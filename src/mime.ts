import { Buffer } from 'node:buffer'
import type { Source } from './codec.ts'

// A range can start in the middle of a base64 triple. Pad only once,
// at the end of the whole stream.
export function base64(input: Source): Source {
  return {
    length: 4 * Math.ceil(input.length / 3),
    async *chunks() {
      let carry = Buffer.alloc(0)
      for await (const chunk of input.chunks()) {
        const bytes = carry.length ? Buffer.concat([carry, chunk]) : chunk
        const end = bytes.length - (bytes.length % 3)
        if (end) yield Buffer.from(bytes.toString('base64', 0, end), 'ascii')
        carry = Buffer.from(bytes.subarray(end))
      }
      if (carry.length) yield Buffer.from(carry.toString('base64'), 'ascii')
    },
  }
}
