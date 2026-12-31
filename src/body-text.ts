import { decodeHTMLStrict } from 'entities'
import { Parser } from 'htmlparser2'

// Snippets and even text/plain alternatives can contain HTML. Require a
// recognizable tag, so comparisons, <user@example.org> and <https://...>
// in ordinary mail do not get passed through an HTML parser.
const markup =
  /<!--|<!doctype\s+html|<\/?(?:html|head|title|body|style|script|meta|link|font|center|div|span|p|br|hr|b|strong|i|em|u|a|img|table|thead|tbody|tr|td|th|h[1-6]|ul|ol|li|blockquote|pre|section|article|header|footer|main|address|aside|button|label|small|sup|sub|mark|template|noscript)(?=[\s/>])/i
const invisible = new Set(['head', 'title', 'style', 'script', 'noscript', 'template', 'svg', 'iframe'])
const blocks = new Set(
  'address article aside blockquote br center div dl dt dd footer h1 h2 h3 h4 h5 h6 header hr li main ol p pre section table td th tr ul'.split(
    ' ',
  ),
)
const hiddenStyle =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|mso-hide\s*:\s*all|opacity\s*:\s*0)\s*(?:!important\s*)?(?:;|$)/i

// Produce text only. Never load external resources or include attributes
// such as tracking URLs. Stop once even a one-byte encoding would exceed
// the client's budget. bodyData applies the actual UTF-8 truncation.
export function bodyText(input: string, html: boolean, limit: number) {
  if (!html) {
    if (!markup.test(input)) {
      // Require a semicolon in plain text to avoid changing URL parameters.
      if (!input.includes('&')) return input
      const decoded = decodeHTMLStrict(input)
      if (decoded === input || !markup.test(decoded)) return decoded
      input = decoded
    }
    // Mixed plain text and markup can also contain angle-bracketed links.
    input = input.replace(/<(?=https?:\/\/|mailto:|[^<>\s@]+@)/gi, '&lt;')
  }
  let text = ''
  let gap = ''
  let hidden = 0
  let depth = 0
  const parser = new Parser({
    onopentag(name, attrs) {
      if (++depth > 128) return parser.pause()
      if (
        hidden ||
        invisible.has(name) ||
        Object.hasOwn(attrs, 'hidden') ||
        attrs['aria-hidden']?.toLowerCase() === 'true' ||
        hiddenStyle.test(attrs.style ?? '')
      )
        hidden++
      else if (blocks.has(name)) gap = '\n'
    },
    onclosetag(name) {
      depth--
      if (hidden) hidden--
      else if (blocks.has(name)) gap = '\n'
    },
    ontext(chunk) {
      if (hidden) return
      // Mail preheaders often use zero-width characters and nonbreaking
      // spaces as padding. Keep inline words together across tag boundaries.
      const value = chunk.replace(/[\u00ad\u034f\u200b\u200c\ufeff]/g, '').replace(/\s+/g, ' ')
      const visible = value.trim()
      if (visible) {
        if (text) text += gap || (value.startsWith(' ') ? ' ' : '')
        text += visible
        gap = ''
        if (text.length > limit) parser.pause()
      }
      if (!gap && value.endsWith(' ')) gap = ' '
    },
  })
  // A single text node can be the entire newsletter. Feeding chunks also
  // bounds the work between calls to ontext, where we can stop parsing.
  for (let i = 0; i < input.length; i += 4096) {
    parser.write(input.slice(i, i + 4096))
    if (text.length > limit || depth > 128) return text
  }
  parser.end()
  return text
}
