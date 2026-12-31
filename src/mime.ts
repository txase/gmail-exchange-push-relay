import { Buffer } from 'node:buffer'
import type { Source } from './codec.ts'

// Gmail feeds complete base64 triples up to the final chunk.
export function base64(input: Source): Source {
  return {
    length: 4 * Math.ceil(input.length / 3),
    *chunks() {
      for (const b of input.chunks()) yield Buffer.from(b.toString('base64'), 'ascii')
    },
  }
}
