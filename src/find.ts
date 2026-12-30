import { all, get, sub, page, type Tag } from './codec.ts'
import { hash } from './credentials.ts'
import {
  listing,
  listPage,
  rememberSearch,
  searchLifetime,
  searchMessage,
  type MailSearch,
  type Tree,
} from './folders.ts'
import { ConnectionFailure, GmailHttpError, TooLarge } from './google.ts'
import { FindCache, usageForLists, type FindUsage } from './find-cache.ts'
import { inView } from './inbox.ts'
import { A, E, I, type Message } from './mail.ts'
import { searchScope, SearchPause } from './search-budget.ts'

const F = page(25)
const E2 = page(22)
// Leave room for follow-up reads even on a cold cache (3,011 units).
const limit = 150

export class FindFailure extends Error {
  constructor(stage: string, error: unknown) {
    const status =
      error instanceof GmailHttpError || error instanceof ConnectionFailure ? error.status : undefined
    const quota = status === 429 || (error instanceof GmailHttpError && error.quota)
    super(
      stage +
        ' · ' +
        (quota
          ? 'Gmail rate or quota limit'
          : status
            ? 'Gmail HTTP ' + status
            : error instanceof TooLarge
              ? 'Response too large'
              : 'Request failed'),
    )
  }
}

async function request<T>(stage: string, task: Promise<T>) {
  try {
    return await task
  } catch (e) {
    if (
      e instanceof FindFailure ||
      e instanceof SearchPause ||
      (e instanceof GmailHttpError && e.status === 401)
    )
      throw e
    throw new FindFailure(stage, e)
  }
}

// Translate a bounded subset of KQL. Only emit operators we understand.
// In particular a user-supplied term must not select a different Gmail label.
export function findTerms(text: string) {
  if (!text.trim() || text.length > 256 || /[\x00-\x1f\\]/.test(text)) return
  const word = /(?:(from|to|subject|cc|bcc|before|after):\s*)?(?:"([^"]+)"|([^\s"():*]+))(\*)?(?=\s|$)/iy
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
    if (!value) return
    const name = field?.toLowerCase()
    if (name === 'before' || name === 'after') {
      const date = value.replaceAll('/', '-')
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        !Number.isFinite(Date.parse(date)) ||
        new Date(date).toISOString().slice(0, 10) !== date ||
        token[4]
      )
        return
      terms.push(name + ':' + date.replaceAll('-', '/'))
    } else terms.push((name ? name + ':' : '') + '"' + value + '"')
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
  previews: FindCache,
  known?: (folder: string, remote: string) => Message | undefined,
) {
  let usage: FindUsage | undefined
  const invalid = (note: string) => ({ result: F('Find', F('Status', 2)), note, usage })
  const respond = (status: number, note: string, ...items: (Tag | undefined)[]) => ({
    result: F('Find', F('Status', 1), F('Response', I('Store', 'Mailbox'), F('Status', status), ...items)),
    note,
    usage,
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
  const scope = !folder ? 'Mailbox' : folder.label === 'INBOX' ? 'Inbox' : 'Folder'

  // Bind continuation pages to both SearchId and criteria. No query, SearchId,
  // headers or snippets are kept in the six-entry mailbox cache.
  const key = 'search:f' + hash(JSON.stringify([id, folder?.id, terms])).slice(0, 16)
  let entry = cache.get<MailSearch>(key)
  if (entry && entry.when <= Date.now() - searchLifetime) entry = undefined
  const when = entry?.when ?? Date.now()
  const meter = searchScope.getStore()
  meter?.begin(when, { id, terms, folder: folder?.id, start, cached: !!entry })
  if (entry?.usage) usage = { ...entry.usage }
  // Mail may probe once past the last page even after receiving Total.
  // Return an empty success without waking Gmail or dropping earlier hits.
  const available = entry?.ids.filter(Boolean).length
  if (available !== undefined && start >= available && (end >= start || start === available)) {
    return respond(
      1,
      scope + ' · End of results · ' + available + (entry?.more ? ' (capped)' : '') + ' · requested ' + range,
      F('Total', available),
    )
  }
  if (start > end) return invalid('Invalid range')
  if (!entry && start) return respond(4, 'Restart search at first page')
  const access = await token()
  let checkFiles: (() => Promise<void>) | undefined
  if (!entry) {
    const label = folder?.label ?? ''
    const { ids, more, threads } = await request(
      'List matches',
      listPage(access, label, limit, '', terms, true),
    )
    // Metadata lacks the MIME tree. One extra ID list preserves paperclips
    // without charging for a full message read on every result.
    entry = {
      ids,
      more,
      attachments: [],
      when,
      folder: 's' + hash(JSON.stringify([key, ids])).slice(0, 16),
      collections: {},
      issued: {},
    }
    // Run the attachment list alongside history validation or the
    // first preview reads. Both share the same bounded request pool.
    const snapshot = entry
    if (ids.length)
      checkFiles = async () => {
        const files = new Set(
          await request(
            'Check attachments',
            listing(access, label, limit, '', '(' + terms + ') has:attachment'),
          ),
        )
        snapshot.attachments = ids.flatMap((id, i) => (files.has(id) ? [i] : []))
      }
    usage = usageForLists(ids.length ? 2 : 1)
    previews.associate(entry.folder, threads)
  }
  // A message can leave the folder between listing IDs and getting previews.
  // Skip stale rows in the page offsets without renumbering issued ServerIds.
  const positions = entry.ids.flatMap((id, i) => (id ? [i] : []))
  // Only a fully validated, cached page can use all 48 positions.
  const candidates = positions.slice(start, Math.min(end + 1, start + 48))
  const messages = candidates.map((index) => searchMessage(entry, index))
  const pageUsage = usage ?? usageForLists(0)
  const summaries = await request(
    'Read metadata · requested ' + range,
    previews.page(access, messages, entry.folder, pageUsage, start, checkFiles),
  )
  current()
  const results: Tag[] = []
  let synced = 0,
    snippets = 0
  for (const [i, mail] of summaries.entries()) {
    const index = candidates[i]
    const labels = mail?.labels ?? []
    const target = folder ?? tree.folders.find((f) => f.label && inView(f.label, labels))
    if (!mail || !target || !inView(target.label, labels)) {
      entry.ids[index] = ''
      delete entry.collections![index]
      if (entry.issued) delete entry.issued[index]
      continue
    }
    // Match existing items only in the delivered view of this login.
    // For older mail, keep a stable read-only identifier across queries.
    // An unexpired search still has to authorize the exact folder and ID.
    const remote = entry.ids[index]
    const existing = known?.(target.id, remote)
    let serverId = messages[i].id
    if (entry.issued) {
      serverId = existing?.id ?? 'u' + hash(JSON.stringify([target.id, remote])).slice(0, 24) + ':1'
      entry.issued[index] = serverId
      if (existing) synced++
    }
    if (mail.snippet) snippets++
    entry.collections![index] = target.id
    results.push(
      F(
        'Result',
        A('Class', 'Email'),
        A('ServerId', serverId),
        A('CollectionId', target.id),
        F(
          'Properties',
          E('Subject', mail.subject),
          mail.date ? E('DateReceived', mail.date) : undefined,
          E('DisplayTo', mail.to),
          mail.cc ? F('DisplayCc', mail.cc) : undefined,
          E('Importance', 1),
          E('Read', !existing?.sentAsRead && labels.includes('UNREAD') ? 0 : 1),
          E2('IsDraft', labels.includes('DRAFT') ? 1 : 0),
          mail.snippet ? F('Preview', mail.snippet) : undefined,
          entry.attachments ? F('HasAttachments', entry.attachments.includes(index) ? 1 : 0) : undefined,
          E('From', mail.from),
        ),
      ),
    )
  }
  if (usage) entry.usage = usage
  rememberSearch(cache, key, entry)
  const total = entry.ids.filter(Boolean).length
  // Count only older messages actually sent on this page. No individual dates
  // or message identifiers go into the activity log.
  const cutoff = Date.now() - 30 * 86400000
  const older = results.filter(
    (hit) => Date.parse(get(sub(hit, 'Properties'), 'DateReceived')) < cutoff,
  ).length
  meter?.page(total, !!entry.more, results.length, older, snippets, synced, usage)
  const sent = results.length ? start + 1 + '–' + (start + results.length) : '0'
  return respond(
    1,
    scope +
      ' · ' +
      sent +
      ' of ' +
      total +
      (entry.more ? ' (capped)' : '') +
      (results.length ? ' · ' + older + ' older than 30 days' : '') +
      ' · requested ' +
      range,
    ...results,
    results.length ? F('Range', start + '-' + (start + results.length - 1)) : undefined,
    F('Total', total),
  )
}
