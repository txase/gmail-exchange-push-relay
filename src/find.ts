import { all, get, sub, page, type Tag } from './codec.ts'
import { hash } from './credentials.ts'
import {
  listing,
  rememberSearch,
  searchLifetime,
  searchMessage,
  type MailSearch,
  type Tree,
} from './folders.ts'
import { GmailNotFound } from './google.ts'
import { inView, preview } from './inbox.ts'
import { A, E, I } from './mail.ts'

const F = page(25)
const E2 = page(22)

// Translate a bounded subset of KQL. Only emit operators we understand.
// In particular a user-supplied term must not select a different Gmail label.
export function findTerms(text: string) {
  if (!text.trim() || text.length > 256 || /[\x00-\x1f\\]/.test(text)) return
  const word = /(?:(from|to|subject|cc|bcc|body):\s*)?(?:"([^"]+)"|([^\s"():*]+))(\*)?(?=\s|$)/iy
  const terms: string[] = []
  let join = false
  for (let i = 0; i < text.length; ) {
    if (/\s/.test(text[i])) {
      i++
      continue
    }
    word.lastIndex = i
    const token = word.exec(text)
    if (!token) return
    i = word.lastIndex
    const [, field, phrase, plain] = token
    if (!field && plain && /^(AND|OR|NOT)$/.test(plain)) {
      if (!terms.length || join || plain === 'NOT') return
      if (plain === 'OR') terms.push('OR')
      join = true
      continue
    }
    const value = (phrase ?? plain).trim()
    if (!value || field?.toLowerCase() === 'body') return
    terms.push((field ? field.toLowerCase() + ':' : '') + '"' + value + '"')
    join = false
  }
  if (!join && terms.length) return terms.join(' ')
}

export async function findMail(
  n: Tag,
  token: () => Promise<string>,
  tree: Tree,
  cache: SyncKvStorage,
  current: () => void,
) {
  const invalid = (note: string) => ({ result: F('Find', F('Status', 2)), note })
  const respond = (status: number, note: string, ...items: (Tag | undefined)[]) => ({
    result: F('Find', F('Status', 1), F('Response', I('Store', 'Mailbox'), F('Status', status), ...items)),
    note,
  })
  const execute = sub(n, 'ExecuteSearch')
  const criterion = sub(execute, 'MailBoxSearchCriterion')
  const query = sub(criterion, 'Query')
  const options = sub(criterion, 'Options')
  const id = get(n, 'SearchId').toLowerCase()
  if (sub(execute, 'GalSearchCriterion')) return invalid('Directory search unsupported')
  if (
    n.page !== 25 ||
    execute?.children.length !== 1 ||
    !query ||
    all(n, 'ExecuteSearch').length !== 1 ||
    all(criterion, 'Query').length !== 1 ||
    all(criterion, 'Options').length > 1 ||
    all(n, 'SearchId').length !== 1 ||
    !id ||
    id.length > 128
  )
    return invalid('Invalid search request')
  if (
    get(query, 'Class', 'Email') !== 'Email' ||
    all(query, 'Class').length > 1 ||
    all(query, 'CollectionId').length > 1 ||
    all(query, 'FreeText').length !== 1 ||
    query.children.some((c) => !['Class', 'CollectionId', 'FreeText'].includes(c.name))
  )
    return invalid('Unsupported search filters')
  const terms = findTerms(get(query, 'FreeText'))
  if (!terms) return invalid('Unsupported search expression')
  const collection = sub(query, 'CollectionId')
  const folder = tree.folders.find((f) => f.id === collection?.value)
  if (collection && !folder?.label) return invalid('Unknown folder')
  if (folder && sub(options, 'DeepTraversal') && tree.folders.some((f) => f.parent === folder.id))
    return invalid('Subfolder search unsupported')
  const range = get(options, 'Range', '0-3')
  if (all(options, 'Range').length > 1 || !/^\d{1,3}-\d{1,3}$/.test(range)) return invalid('Invalid range')
  const [start, end] = range.split('-').map(Number)
  if (start > end || start >= 100) return invalid('Range outside search limit')

  // Bind continuation pages to both SearchId and criteria. No query, SearchId,
  // headers or snippets are kept in the six-entry mailbox cache.
  const key = 'search:f' + hash(JSON.stringify([id, folder?.id, terms])).slice(0, 16)
  let entry = cache.get<MailSearch>(key)
  if (entry && entry.when <= Date.now() - searchLifetime) entry = undefined
  if (!entry && start) return respond(4, 'Restart search at first page')
  const access = await token()
  if (!entry) {
    const ids = await listing(access, folder?.label ?? '', 100, '', terms)
    entry = {
      ids,
      when: Date.now(),
      folder: 's' + hash(JSON.stringify([key, ids])).slice(0, 16),
      collections: {},
    }
  }
  // A message can leave the folder between listing IDs and getting previews.
  // Skip stale rows in the page offsets without renumbering issued ServerIds.
  const positions = entry.ids.flatMap((id, i) => (id ? [i] : []))
  const batch = positions.slice(start, Math.min(end + 1, start + 4))
  const messages = batch.map((index) => searchMessage(entry, index))
  const summaries = await Promise.all(
    messages.map((m) =>
      preview(access, m).catch((e) => {
        if (e instanceof GmailNotFound) return
        throw e
      }),
    ),
  )
  current()
  const results: Tag[] = []
  for (const [i, mail] of summaries.entries()) {
    const index = batch[i]
    const labels = mail?.labels ?? []
    const target = folder ?? tree.folders.find((f) => f.label && inView(f.label, labels))
    if (!mail || !target || !inView(target.label, labels)) {
      entry.ids[index] = ''
      delete entry.collections![index]
      continue
    }
    entry.collections![index] = target.id
    results.push(
      F(
        'Result',
        A('Class', 'Email'),
        A('ServerId', messages[i].id),
        A('CollectionId', target.id),
        F(
          'Properties',
          E('Subject', mail.subject),
          E('DateReceived', mail.date),
          E('DisplayTo', mail.to),
          mail.cc ? F('DisplayCc', mail.cc) : undefined,
          E('Importance', 1),
          E('Read', labels.includes('UNREAD') ? 0 : 1),
          E2('IsDraft', labels.includes('DRAFT') ? 1 : 0),
          F('Preview', mail.snippet),
          F('HasAttachments', mail.attachments ? 1 : 0),
          E('From', mail.from),
        ),
      ),
    )
  }
  rememberSearch(cache, key, entry)
  const total = entry.ids.filter(Boolean).length
  const scope = !folder ? 'Mailbox' : folder.label === 'INBOX' ? 'Inbox' : 'Folder'
  return respond(
    1,
    scope + ' · ' + results.length + ' of ' + total + ' returned',
    ...results,
    results.length ? F('Range', start + '-' + (start + results.length - 1)) : undefined,
    F('Total', total),
  )
}
