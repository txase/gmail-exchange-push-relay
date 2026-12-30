import { exerciseFind } from './find.mjs'
import { exerciseInbox, historyLimits } from './history.mjs'
import { strict as assert } from 'node:assert'
import { A, E, I, B, M, P, F, S, G } from '../src/mail.ts'
import { page, sub, get, all, encode, query } from '../src/codec.ts'
import { audience } from '../src/google.ts'
const Q = page(15),
  C = page(21)
export async function pilot({ a, b, origin, owner, headers, receipt, push, project }) {
  const { request, box, user } = a
  const stats = async () => (await fetch(origin + '/__trialStats')).json()
  for (const mode of ['start', 'paging', 'unpage'])
    assert.equal(
      (
        await fetch(origin + '/owner/scroll', {
          method: 'POST',
          headers,
          body: JSON.stringify({ user, mode }),
        })
      ).status,
      400,
    )
  const opts = { box, user, mode: 'trial', limit: 50, organize: false, drafts: false, send: 'off' }
  const setting = (data) => owner('pilot', { ...opts, ...data })
  const denied = async (payload, status) => {
    const r = await fetch(origin + '/owner/pilot', { method: 'POST', headers, body: JSON.stringify(payload) })
    assert.equal(r.status, status)
  }
  await denied({ ...opts, user: b.user }, 400)
  await denied({ ...opts, organize: true }, 409)
  const compact = Buffer.from([141, 16, 0, 0, 1, 65, 0, 0]).toString('base64')
  assert.equal(query(new URL('https://localhost/?' + compact)).cmd, 'Search')
  const baseline = await a.capabilities()
  assert(!baseline.get('MS-ASProtocolCommands').includes('Search'))
  const scope = (inboxPushOnly) => owner('pilot', { box, user, mode: 'push', inboxPushOnly })
  await denied({ box, user, mode: 'push', inboxPushOnly: true }, 409)
  const preview = await setting({})
  const readOnly = await a.capabilities()
  assert(readOnly.get('MS-ASProtocolCommands').includes('Search'))
  assert(!readOnly.get('MS-ASProtocolCommands').includes('SendMail'))
  assert.equal(preview.pilot.user, user)
  assert.equal(preview.pilot.inboxPushOnly, false)
  await denied({ box, user: b.user, mode: 'push', inboxPushOnly: true }, 400)
  await denied({ box, user, mode: 'push', inboxPushOnly: 'false' }, 400)
  const restricted = await scope(true)
  assert.deepEqual(restricted.pilot, { ...preview.pilot, inboxPushOnly: true })
  assert.equal((await setting({})).pilot.inboxPushOnly, true)
  assert.equal((await owner('health', { box })).pilot.inboxPushOnly, true)
  assert.equal((await scope(false)).pilot.inboxPushOnly, false)
  console.log(
    'PASS push scope persists on paired login, validates owner input and leaves mail access unchanged',
  )
  assert.equal(preview.pilot.send, 'off')
  assert(!preview.pilot.ready)
  assert.deepEqual(preview.backup, receipt)
  const folders = (key) => request(F('FolderSync', F('SyncKey', key)))
  const fromStandard = await folders(1)
  assert.equal(get(fromStandard, 'Status'), '1')
  const newFolders = all(sub(fromStandard, 'Changes'), 'Add')
  assert(!newFolders.some((f) => get(f, 'DisplayName') === 'Inbox' || get(f, 'ServerId') === '2'))
  assert(newFolders.some((f) => get(f, 'DisplayName') === 'Archive'))
  const staleStandard = await request(
    A('Sync', A('Collections', A('Collection', A('SyncKey', a.key), A('CollectionId', '2')))),
  )
  assert.equal(get(sub(sub(staleStandard, 'Collections'), 'Collection'), 'Status'), '3')
  const tree = await folders(0)
  const adds = all(sub(tree, 'Changes'), 'Add')
  const folder = (name) =>
    get(
      adds.find((x) => get(x, 'DisplayName') === name),
      'ServerId',
    )
  const inbox = folder('Inbox'),
    archive = folder('Archive'),
    trash = folder('Trash'),
    projects = folder('Projects'),
    receipts = folder('Receipts'),
    draft = folder('Drafts')
  assert.equal(inbox, '2')
  const names = await owner('label-names', { box })
  assert.deepEqual(Object.values(names).sort(), ['Home/Trips', 'Projects', 'Projects/Receipts'])
  assert(Object.keys(names).every((code) => /^Label #[A-F0-9]{8}$/.test(code)))
  assert.deepEqual(await owner('label-names', { box: b.box }), {})
  assert.equal(
    get(
      adds.find((x) => get(x, 'DisplayName') === 'Receipts'),
      'ParentId',
    ),
    projects,
  )
  assert.equal(
    get(
      adds.find((x) => get(x, 'DisplayName') === 'Trips'),
      'ParentId',
    ),
    folder('Home'),
  )
  assert.equal(get(sub(await folders(get(tree, 'SyncKey')), 'Changes'), 'Count'), '0')
  assert.equal(get(sub(await b.request(F('FolderSync', F('SyncKey', 0))), 'Changes'), 'Count'), '1')
  const keys = {}
  const sync = async (f, ops = [], more = []) => {
    const response = await request(
      A(
        'Sync',
        A(
          'Collections',
          A(
            'Collection',
            A('SyncKey', keys[f] ?? 0),
            A('CollectionId', f),
            ...more,
            ops.length ? A('Commands', ...ops) : undefined,
          ),
        ),
      ),
    )
    const col = sub(sub(response, 'Collections'), 'Collection')
    assert.equal(get(col, 'Status'), '1', 'sync ' + f + ' ' + JSON.stringify(response)?.slice(0, 150))
    keys[f] = get(col, 'SyncKey')
    return col
  }
  const initial = async (f) => {
    await sync(f)
    return all(sub(await sync(f), 'Commands'), 'Add')
  }
  const group = await request(
    A(
      'Sync',
      A(
        'Collections',
        ...adds.map((f) => A('Collection', A('SyncKey', 0), A('CollectionId', get(f, 'ServerId')))),
      ),
    ),
  )
  assert.equal(all(sub(group, 'Collections'), 'Collection').length, adds.length)
  let pages = all(sub(group, 'Collections'), 'Collection')
  for (let i = 0; i < 8; i++) {
    const req = pages.map((c) =>
      A('Collection', A('SyncKey', get(c, 'SyncKey')), A('CollectionId', get(c, 'CollectionId'))),
    )
    const batch = await request(A('Sync', A('Collections', ...req)))
    pages = all(sub(batch, 'Collections'), 'Collection')
    assert.deepEqual(
      pages.map((c) => get(c, 'CollectionId')),
      adds.map((f) => get(f, 'ServerId')),
    )
    assert(pages.every((c) => get(c, 'Status') === '1'))
    if (!pages.some((c) => sub(c, 'MoreAvailable'))) break
  }
  assert(!pages.some((c) => sub(c, 'MoreAvailable')), 'multi-folder sync must converge')
  const contents = await initial(inbox)
  const find = (items, id) =>
    get(
      items.find((m) => get(sub(m, 'ApplicationData'), 'Subject') === 'invoice ' + id),
      'ServerId',
    )
  assert.equal(get(sub(contents[0], 'ApplicationData'), 'Cc'), 'copy@example.org')
  assert.equal(get(sub(contents[0], 'ApplicationData'), 'ReplyTo'), 'reply@example.org')
  const recent = find(contents, 'recent'),
    second = find(contents, 'second')
  assert(recent && second)
  const nested = await initial(receipts)
  assert(find(nested, 'recent'))
  const old = await initial(archive)
  assert(find(old, 'old'))
  assert(find(await initial(folder('Sent')), 'yesterday'))
  assert(find(await initial(folder('Junk')), 'junk'))
  const deleted = find(await initial(trash), 'gone')
  assert(deleted)
  const drafts = await initial(draft)
  assert(find(drafts, 'draft-old'))
  const ref = get(sub(sub(sub(nested[0], 'ApplicationData'), 'Attachments'), 'Attachment'), 'FileReference')
  const file = await request(I('ItemOperations', I('Fetch', B('FileReference', ref))))
  assert.equal(get(sub(sub(sub(file, 'Response'), 'Fetch'), 'Properties'), 'Data'), 'cGRm')
  const move = async (id, from, to) =>
    sub(
      await request(M('MoveItems', M('Move', M('SrcMsgId', id), M('SrcFldId', from), M('DstFldId', to)))),
      'Response',
    )
  const del = (id) => A('Delete', A('ServerId', id))
  const change = (id, ...tags) => A('Change', A('ServerId', id), A('ApplicationData', ...tags))
  assert.equal(get(await move(recent, inbox, archive), 'Status'), '5')
  const afterArchive = await sync(archive)
  assert.equal(get(afterArchive, 'CollectionId'), archive)
  assert(!sub(afterArchive, 'Commands'))
  const afterInbox = await sync(inbox)
  assert.equal(get(afterInbox, 'CollectionId'), inbox)
  assert(!sub(afterInbox, 'Commands'))
  assert.deepEqual((await stats()).items.recent, ['INBOX', 'UNREAD', 'Label_1', 'Label_2'])
  const previewDel = await sync(inbox, [del(second)], [A('DeletesAsMoves', 1)])
  assert.equal(get(sub(sub(previewDel, 'Responses'), 'Delete'), 'Status'), '6')
  assert.deepEqual((await stats()).changes, [])
  const search = Q(
    'Search',
    Q(
      'Store',
      Q('Name', 'Mailbox'),
      Q('Query', Q('And', A('Class', 'Email'), Q('FreeText', 'invoice'))),
      Q('Options', Q('Range', '0-9')),
    ),
  )
  const result = sub(sub(await request(search), 'Response'), 'Store')
  assert.equal(get(result, 'Total'), '1')
  const longId = get(sub(result, 'Result'), 'LongId')
  assert(longId)
  assert.equal(get(sub(sub(result, 'Result'), 'Properties'), 'Subject'), 'invoice old')
  const hit = await request(I('ItemOperations', I('Fetch', Q('LongId', longId))))
  assert.equal(get(sub(sub(sub(hit, 'Response'), 'Fetch'), 'Properties'), 'Subject'), 'invoice old')
  assert.equal(encode(Q('LongId'))[6], 0x18)
  const latestActivity = async () => (await owner('health', { box })).events[0]
  const scoped = Q(
    'Search',
    Q(
      'Store',
      Q('Name', 'Mailbox'),
      Q('Query', Q('And', A('Class', 'Email'), A('CollectionId', inbox), Q('FreeText', 'lighthouse'))),
      Q('Options', Q('RebuildResults'), Q('Range', '0-24'), Q('DeepTraversal')),
    ),
  )
  for (const protocol of [{ header: '16.0' }, { compact: 160, code: 16 }]) {
    const response = await request(scoped, 200, undefined, undefined, protocol)
    const store = sub(sub(response, 'Response'), 'Store')
    const item = sub(store, 'Result')
    assert.equal(get(store, 'Total'), '1')
    assert.equal(get(item, 'CollectionId'), inbox)
    assert.equal(get(sub(item, 'Properties'), 'DateReceived'), '2019-01-13T23:00:00.000Z')
    assert.equal((await latestActivity()).note, 'Mailbox · 1 of 1 returned')
    const fetch = I(
      'Fetch',
      I('Store', 'Mailbox'),
      A('CollectionId', inbox),
      Q('LongId', get(item, 'LongId')),
    )
    const opened = await request(I('ItemOperations', fetch))
    assert.equal(get(sub(sub(sub(opened, 'Response'), 'Fetch'), 'Properties'), 'Subject'), 'lighthouse')
  }
  const rejectedSearch = Q(
    'Search',
    Q(
      'Store',
      Q('Name', 'Mailbox'),
      Q('Query', Q('And', A('CollectionId', 'bad'), Q('FreeText', 'lighthouse'))),
    ),
  )
  await request(rejectedSearch)
  assert.equal((await latestActivity()).note, 'Mailbox · Store status 2')
  assert.doesNotMatch(readOnly.get('MS-ASProtocolCommands'), /Find|ResolveRecipients/)
  const prior = await latestActivity()
  await request(scoped, 501, undefined, undefined, {
    command: 'ResolveRecipients',
    device: 'DifferentDevice',
  })
  assert.deepEqual(await latestActivity(), prior)
  for (const [protocol, name] of [
    [{ command: 'ResolveRecipients' }, 'ResolveRecipients'],
    [{ compact: 160, code: 21 }, 'ResolveRecipients'],
    [{ command: 'PrivateCommand' }, 'Other command'],
  ]) {
    await request(scoped, 501, undefined, undefined, protocol)
    assert.equal((await latestActivity()).note, name + ' · HTTP 501')
  }
  await exerciseFind({
    request,
    b,
    inbox,
    archive,
    sync,
    keys,
    stats,
    activity: latestActivity,
    recent,
    report: async () => (await owner('health', { box })).search,
  })
  const diagnostics = await owner('health', { box })
  assert.doesNotMatch(JSON.stringify(diagnostics), /lighthouse|PrivateCommand|overquota|marker/i)
  assert.equal(diagnostics.timings.length, 6)
  const paused = diagnostics.timings.at(-1)
  assert.equal(paused.errors, 1)
  assert.equal(paused.units, 0)
  assert.equal(paused.sameId, true)
  assert.equal(paused.sameTerms, false)
  assert(paused.received > 1 && paused.queued <= paused.started)
  console.log('PASS older Inbox search, combined IDs, paired-only redacted search diagnostics')
  assert.equal(encode(C('MIME'))[6], 0x10)
  console.log(
    'PASS isolated trial folders, virtual and real parents, archived mail, drafts, scoped attachments, preview protection, server search and long ID',
  )
  const raw = (to = 'one@example.org') =>
    Buffer.from(
      'From: One <one@example.org>\r\nTo: ' +
        to +
        '\r\nSubject: Sample\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="sample"\r\n\r\n--sample\r\nContent-Type: text/plain\r\n\r\nHello\r\n--sample\r\nContent-Disposition: attachment; filename=sample.txt\r\nContent-Transfer-Encoding: base64\r\n\r\ndGVzdA==\r\n--sample--\r\n',
    )
  const submit = (id, bytes, cmd = 'SendMail', ...rest) =>
    C(cmd, C('ClientId', id), C('SaveInSentItems'), ...rest, { ...C('MIME'), opaque: bytes })
  const disabled = await request(submit('off', raw()))
  assert(get(disabled, 'Status'))
  assert.equal((await stats()).sent.length, 0)
  await denied({ ...opts, send: 'on' }, 409)
  const diagnostic = async () => (await owner('health', { box })).pilot.draftStatus
  assert.equal(await diagnostic(), undefined)
  await setting({ organize: true, drafts: true, send: 'off' })
  assert.deepEqual(await diagnostic(), {})
  const offered = await a.capabilities()
  assert.equal(offered.get('MS-ASProtocolVersions'), '14.1,16.0')
  assert(!offered.get('MS-ASProtocolCommands').includes('SendMail'))
  const observed = await diagnostic()
  assert(observed.optionsAt && !observed.version)
  const withProtocol = (n, protocol) => request(n, 200, undefined, undefined, protocol)
  await withProtocol(F('FolderSync', F('SyncKey', get(tree, 'SyncKey'))), {
    header: '14.1',
    headers: (h) => {
      assert.equal(h.get('MS-ASProtocolVersions'), '14.1,16.0')
      assert(!h.has('X-MS-RP'))
      assert(!h.get('MS-ASProtocolCommands').includes('SendMail'))
    },
  })
  assert.equal((await diagnostic()).version, '14.1')
  assert(!(await diagnostic()).folderAt)
  const draftSync = (key, ...ops) =>
    A(
      'Sync',
      A(
        'Collections',
        A(
          'Collection',
          A('SyncKey', key),
          A('CollectionId', draft),
          ops.length ? A('Commands', ...ops) : undefined,
        ),
      ),
    )
  await withProtocol(draftSync(keys[draft]), { header: '14.1' })
  const folderOnly = await diagnostic()
  assert(folderOnly.folderAt && folderOnly.folderVersion === '14.1' && !folderOnly.save)
  await withProtocol(draftSync(keys[draft]), { header: 'private-header' })
  assert.equal((await diagnostic()).version, 'unknown')
  const createTest = A(
    'Add',
    A('ClientId', 'private-client'),
    A(
      'ApplicationData',
      E('Subject', 'private-subject'),
      B('Attachments'),
      B('Body', B('Type', 1), B('Data', 'private-text')),
    ),
  )
  const blocked = await withProtocol(draftSync(0, createTest), { compact: 160, header: '14.1' })
  const firstDraft = await diagnostic()
  assert.equal(firstDraft.version, '16.0')
  assert.equal(firstDraft.save.result, 'Sync key mismatch')
  assert.equal((await stats()).changes.length, 0)
  const firstPage = await withProtocol(
    draftSync(get(sub(sub(blocked, 'Collections'), 'Collection'), 'SyncKey')),
    { header: '16.0' },
  )
  const loaded = sub(sub(firstPage, 'Collections'), 'Collection')
  assert.equal(get(sub(sub(sub(loaded, 'Commands'), 'Add'), 'ApplicationData'), 'IsDraft'), '1')
  function checkRoot(app) {
    const id = Buffer.from(get(app, 'ConversationId'), 'base64')
    const index = Buffer.from(get(app, 'ConversationIndex'), 'base64')
    assert.equal(id.length, 16)
    assert.equal(index.length, 22)
    assert.equal(index[0], 1)
    assert.deepEqual(index.subarray(6), id)
    const when = Number((BigInt(index.readUIntBE(1, 5)) << 24n) / 10000n - 11644473600000n)
    assert(Math.abs(when - Date.now()) < 120000)
    return { id, index }
  }
  checkRoot(sub(sub(sub(loaded, 'Commands'), 'Add'), 'ApplicationData'))
  keys[draft] = get(loaded, 'SyncKey')
  const created = await withProtocol(draftSync(keys[draft], createTest), { compact: 160 })
  const createdPart = sub(sub(created, 'Collections'), 'Collection')
  keys[draft] = get(createdPart, 'SyncKey')
  assert.equal(get(sub(sub(createdPart, 'Responses'), 'Add'), 'Status'), '1')
  const afterDraft = await diagnostic()
  assert.equal(afterDraft.save.format, 'text with empty attachment field')
  assert.equal(afterDraft.save.editNote, 'Saved separately · Mail requested downloads with the save')
  assert.deepEqual(
    [afterDraft.save.command, afterDraft.save.version, afterDraft.save.result],
    ['Add', '16.0', 'Gmail confirmed'],
  )
  assert.equal((await stats()).changes.at(-1), 'draft POST')
  assert.equal((await stats()).sent.length, 0)
  assert(!JSON.stringify(await owner('health', { box })).includes('private-'))
  assert(!(await owner('health', { box: b.box })).pilot)
  assert(get(await request(submit('draft-only', raw())), 'Status'))
  assert.equal((await stats()).sent.length, 0)
  const body = B('Body', B('Type', 2), B('Data', '<p>private-text</p>'))
  const testAdd = (id, ...other) => A('Add', A('ClientId', id), A('ApplicationData', body, ...other))
  const outcome = async (op, expected, reason) => {
    const col = await sync(draft, [op])
    const response = sub(sub(col, 'Responses'), 'Add')
    assert.equal(get(response, 'Status'), String(expected))
    assert.equal(!!get(response, 'ServerId'), expected === 1)
    assert.equal((await diagnostic()).save.result, reason)
    return get(response, 'ServerId')
  }
  const writes = (await stats()).changes.length
  const attempts = (await stats()).draftAttempts
  assert.equal((await stats()).newDraftReads, 0)
  assert(!sub(createdPart, 'Commands'))
  await fetch(origin + '/__trialDraftLag')
  assert(!sub(await sync(draft), 'Commands'))
  await outcome(
    testAdd('attachment', B('Attachments', B('Add', B('ClientId', 'private-file')))),
    6,
    'Separate draft attachments unsupported',
  )
  await outcome(
    testAdd('double', B('Attachments'), B('Attachments')),
    6,
    'Separate draft attachments unsupported',
  )
  await outcome(
    A('Add', A('ClientId', 'send'), A('ApplicationData', body), page(22)('Send')),
    6,
    'Send or delete blocked',
  )
  await outcome(testAdd('app-send', page(22)('Send')), 6, 'Send or delete blocked')
  await outcome(
    A(
      'Add',
      A('ClientId', 'bad'),
      A('ApplicationData', B('Body', B('Type', 1), B('Truncated', 1), B('Data', 'part'))),
    ),
    6,
    'Truncated draft blocked',
  )
  assert.equal((await stats()).draftAttempts, attempts)

  const draftRetry = testAdd('draft-retry', B('Attachments'))
  await fetch(origin + '/__trialDraft429')
  await outcome(draftRetry, 111, 'Gmail rate limited save · retry later')
  const success = await outcome(draftRetry, 1, 'Gmail confirmed')
  assert.equal((await diagnostic()).save.format, 'HTML with empty attachment field')
  assert.equal(await outcome(draftRetry, 1, 'Gmail confirmed'), success)
  await outcome(
    testAdd('draft-retry', E('Subject', 'different')),
    7,
    'Draft ID reused with different content',
  )
  await fetch(origin + '/__trialDraft403')
  await outcome(testAdd('denied'), 110, 'Gmail rejected save · HTTP 403')
  await fetch(origin + '/__trialDraft503')
  const lost = testAdd('lost')
  await outcome(lost, 110, 'Save unconfirmed · check Gmail')
  await outcome(lost, 110, 'Previous save unconfirmed · check Gmail')
  assert.equal((await stats()).changes.length, writes + 2)
  assert.equal((await stats()).draftAttempts, attempts + 4)
  assert.equal((await stats()).sent.length, 0)
  assert(!JSON.stringify(await owner('health', { box })).includes('private-'))
  console.log(
    'PASS draft attachment fields, send guards, delayed listing, rate limit retry, redacted denial and no duplicate after lost confirmation',
  )
  const mimeAdd = (id, raw) =>
    A('Add', A('ClientId', id), A('ApplicationData', B('Body', B('Type', 4), B('Data', raw))))
  const invalid = mimeAdd('private-wrong', 'From: private-other@example.org\r\nSubject: hidden\r\n\r\nbody')
  await outcome(invalid, 6, 'From does not match the connected Gmail address')
  assert.equal((await stats()).draftAttempts, attempts + 4)
  const mime = mimeAdd(
    'private-mime',
    'From:\nSubject: private-subject\nContent-Type: text/plain\n\nprivate-message',
  )
  const sentDraft = await withProtocol(draftSync(keys[draft], mime), { compact: 160 })
  const mimePart = sub(sub(sentDraft, 'Collections'), 'Collection')
  keys[draft] = get(mimePart, 'SyncKey')
  const ack = sub(sub(mimePart, 'Responses'), 'Add')
  assert.equal(get(ack, 'Status'), '1')
  assert(get(ack, 'ServerId'))
  const latest = (await diagnostic()).save
  assert.deepEqual(
    [latest.command, latest.version, latest.format, latest.result],
    ['Add', '16.0', 'MIME · LF headers · empty From', 'Gmail confirmed'],
  )
  assert.equal((await stats()).draftAttempts, attempts + 5)
  assert.equal((await stats()).sent.length, 0)
  assert(!JSON.stringify(await owner('health', { box })).includes('private-'))
  console.log(
    'PASS ActiveSync 16.0 recipient-free MIME Add, safe format labels and precise rejection with sending off',
  )
  const beforeEdits = await stats()
  const upload = (key, ...ops) => {
    const n = draftSync(key, ...ops)
    sub(sub(n, 'Collections'), 'Collection').children.splice(2, 0, A('GetChanges', 0))
    return n
  }
  const exchange = async (request) => {
    const r = await withProtocol(request, { compact: 160 })
    const c = sub(sub(r, 'Collections'), 'Collection')
    assert.equal(get(c, 'Status'), '1')
    assert(!sub(c, 'Commands'))
    return c
  }
  const dataFor = (letter, text) =>
    'Message-ID: <private-' +
    letter +
    '@example.org>\nX-Universally-Unique-Identifier: private-uuid\nSubject: private-same\n\n' +
    text
  // Drain any server changes unrelated to the next two uploads.
  await sync(draft)
  const priorKey = keys[draft]
  const addOriginal = upload(priorKey, mimeAdd('private-first', dataFor('one', 'initial')))
  const original = await exchange(addOriginal)
  const originalAck = sub(sub(original, 'Responses'), 'Add')
  const firstId = get(originalAck, 'ServerId')
  assert(firstId)
  const originalRoot = checkRoot(sub(originalAck, 'ApplicationData'))
  assert.notEqual(get(original, 'SyncKey'), priorKey)
  keys[draft] = get(original, 'SyncKey')
  const replay = await exchange(addOriginal)
  const replayAck = sub(sub(replay, 'Responses'), 'Add')
  assert.equal(get(replayAck, 'ServerId'), firstId)
  assert.deepEqual(checkRoot(sub(replayAck, 'ApplicationData')), originalRoot)
  assert.equal(get(replay, 'SyncKey'), keys[draft])
  assert.equal((await stats()).draftAttempts, beforeEdits.draftAttempts + 1)
  // A stale key never permits a different write.
  const staleDraft = await exchange(upload(priorKey, mimeAdd('private-other', dataFor('bad', 'other'))))
  assert.equal(get(sub(sub(staleDraft, 'Responses'), 'Add'), 'Status'), '7')
  assert.equal((await stats()).draftAttempts, beforeEdits.draftAttempts + 1)
  const readBack = await exchange(draftSync(keys[draft], A('Fetch', A('ServerId', firstId))))
  const props = sub(sub(sub(readBack, 'Responses'), 'Fetch'), 'ApplicationData')
  assert.deepEqual(checkRoot(props), originalRoot)
  assert.equal(get(props, 'IsDraft'), '1')
  assert.equal(get(readBack, 'SyncKey'), keys[draft])
  console.log(
    'PASS 16.0 draft conversation fields, upload-only acknowledgement, lost reply, stale-key refusal, fetch without echo',
  )
  const edited = await exchange(upload(keys[draft], mimeAdd('private-second', dataFor('two', 'updated'))))
  const editedAck = sub(sub(edited, 'Responses'), 'Add')
  const secondId = get(editedAck, 'ServerId')
  assert(secondId && firstId !== secondId)
  assert.notDeepEqual(checkRoot(sub(editedAck, 'ApplicationData')), originalRoot)
  keys[draft] = get(edited, 'SyncKey')
  const removedDraft = await exchange(draftSync(keys[draft], A('Delete', A('ServerId', firstId))))
  assert.equal(get(sub(sub(removedDraft, 'Responses'), 'Delete'), 'Status'), '6')
  keys[draft] = get(removedDraft, 'SyncKey')
  const refreshed = await exchange(draftSync(keys[draft]))
  keys[draft] = get(refreshed, 'SyncKey')
  const pair = await diagnostic()
  assert.equal(pair.removal.note, 'Delete blocked · previous save')
  assert.equal(pair.save.details, 'Upload only · Message-ID different · Apple UUID same')
  assert.equal(pair.save.command, 'Add')
  assert.equal(pair.save.editNote, 'Saved separately · Missing or invalid Apple UUID')
  assert(!JSON.stringify(await owner('health', { box })).includes('private-'))
  const afterEdits = await stats()
  assert.deepEqual(afterEdits.changes.slice(beforeEdits.changes.length), ['draft POST', 'draft POST'])
  assert.equal(Object.keys(afterEdits.drafts).length, Object.keys(beforeEdits.drafts).length + 2)
  assert.equal(afterEdits.sent.length, 0)
  const replace = await exchange(
    upload(keys[draft], change(secondId, B('Body', B('Type', 4), B('Data', dataFor('two', 'newer'))))),
  )
  assert(!sub(replace, 'Responses'))
  keys[draft] = get(replace, 'SyncKey')
  assert.equal((await diagnostic()).save.details, 'Upload only · Message-ID same · Apple UUID same')
  assert.deepEqual((await stats()).changes.slice(afterEdits.changes.length), ['draft PUT'])
  assert.equal(Object.keys((await stats()).drafts).length, Object.keys(afterEdits.drafts).length)
  console.log(
    'PASS paired Add / Delete trace, no destructive write or inferred replacement, explicit Change updates in place',
  )
  const afterChange = await stats()
  await fetch(origin + '/__trialDraftWebSave')
  const relisted = await sync(draft)
  const revised = get(sub(sub(relisted, 'Commands'), 'Add'), 'ServerId')
  assert(revised && revised !== secondId)
  assert.equal(get(sub(sub(relisted, 'Commands'), 'Delete'), 'ServerId'), secondId)
  const staleEdit = await exchange(
    upload(keys[draft], change(secondId, B('Body', B('Type', 4), B('Data', dataFor('two', 'stale'))))),
  )
  assert.equal(get(sub(sub(staleEdit, 'Responses'), 'Change'), 'Status'), '8')
  assert.equal((await stats()).draftAttempts, afterChange.draftAttempts)
  const update = dataFor('three', 'updated again').replace('private-uuid', 'private-new-uuid')
  const separate = await exchange(upload(keys[draft], mimeAdd('private-third', update)))
  keys[draft] = get(separate, 'SyncKey')
  const newDraft = get(sub(sub(separate, 'Responses'), 'Add'), 'ServerId')
  assert(newDraft && newDraft !== revised)
  const block = async (id, expected) => {
    const result = await exchange(draftSync(keys[draft], A('Delete', A('ServerId', id))))
    keys[draft] = get(result, 'SyncKey')
    assert.equal(get(sub(sub(result, 'Responses'), 'Delete'), 'Status'), '6')
    const d = await diagnostic()
    assert.equal(d.save.details, 'Upload only · Message-ID different · Apple UUID different')
    assert.equal(d.removal.note, 'Delete blocked · ' + expected)
    assert(!JSON.stringify(d).includes('private-'))
    assert(!JSON.stringify(d).includes(id))
  }
  await block(revised, 'previous save · different Gmail revision')
  await block(firstId, 'other Gmail draft')
  await block(newDraft, 'latest save')
  const final = await stats()
  assert.deepEqual(final.changes.slice(afterChange.changes.length), ['draft POST'])
  assert.equal(Object.keys(final.drafts).length, Object.keys(afterChange.drafts).length + 1)
  assert(Object.values(final.drafts).includes('private-web-revision'))
  assert.equal(final.sent.length, 0)
  console.log(
    'PASS Drafts web revision, stale edit refusal, unrelated and latest targets, no deletes or sends',
  )
  // A phone can recycle a successful ClientId in a later Drafts Sync.
  // Do not conflate that with either a retry or a Gmail replacement.
  const reuseStart = await stats()
  const olderAdd = mimeAdd('private-recycle', dataFor('before', 'Version 1'))
  const newerAdd = mimeAdd('private-recycle', dataFor('after', 'Version 2'))
  const savedId = (r) => get(sub(sub(r, 'Responses'), 'Add'), 'ServerId')
  const keyBefore = keys[draft]
  const olderReply = await exchange(upload(keyBefore, olderAdd))
  const keyAfter = get(olderReply, 'SyncKey')
  assert.notEqual(keyBefore, keyAfter)
  const conflict = await exchange(upload(keyBefore, newerAdd))
  assert.equal(get(sub(sub(conflict, 'Responses'), 'Add'), 'Status'), '7')
  assert.equal(savedId(await exchange(upload(keyBefore, olderAdd))), savedId(olderReply))
  const newerReply = await exchange(upload(keyAfter, newerAdd))
  assert(savedId(newerReply) && savedId(olderReply))
  assert.notEqual(savedId(newerReply), savedId(olderReply))
  assert.match((await diagnostic()).save.details, /Client ID reused/)
  keys[draft] = get(newerReply, 'SyncKey')
  assert.equal(savedId(await exchange(upload(keyAfter, newerAdd))), savedId(newerReply))
  assert.equal(savedId(await exchange(upload(keys[draft], olderAdd))), savedId(olderReply))
  const reuseEnd = await stats()
  assert.deepEqual(reuseEnd.changes.slice(reuseStart.changes.length), ['draft POST', 'draft POST'])
  assert.equal(Object.keys(reuseEnd.drafts).length, Object.keys(reuseStart.drafts).length + 2)
  assert.equal(reuseEnd.sent.length, 0)
  assert(!JSON.stringify(await owner('health', { box })).includes('private-recycle'))
  console.log(
    'PASS MIME Add ClientId reuse after key advance, stale-key refusal, both receipts and no overwrite',
  )
  await sync(draft)
  const rootOf = (c) => checkRoot(sub(sub(sub(c, 'Responses'), 'Add'), 'ApplicationData'))
  const retire = async (reply) => {
    const id = savedId(reply)
    const result = await exchange(upload(keys[draft], del(id)))
    keys[draft] = get(result, 'SyncKey')
    assert(!sub(result, 'Responses'))
    assert.equal((await diagnostic()).removal.note, 'Old Mail ID retired · Gmail draft kept')
  }
  await setting({ drafts: false })
  assert.equal(await diagnostic(), undefined)
  const draftOnly = await setting({ drafts: true })
  assert(!('matchDrafts' in draftOnly.pilot) && !('editTest' in draftOnly.pilot))
  await denied({ ...opts, mode: 'test-edit' }, 400)
  assert(!(await a.capabilities()).get('MS-ASProtocolCommands').includes('SendMail'))
  await sync(draft)
  const matching = await stats()
  const draftRequest = (which, n, extra = '') => {
    const uuid = which.repeat(8) + '-ae47-4b0d-9ba2-62dcb0d523a2'
    const raw = dataFor(which + n, 'private-body-' + which + n)
      .replace('private-uuid', uuid)
      .replace('Subject:', extra + 'Subject:')
    return upload(keys[draft], mimeAdd('normal-' + which + n, raw))
  }
  const normal = async (which, n, extra) => {
    const r = await exchange(draftRequest(which, n, extra))
    if (!savedId(r)) assert.fail(JSON.stringify((await diagnostic()).save))
    keys[draft] = get(r, 'SyncKey')
    return r
  }
  const a1 = await normal('a', 1)
  assert.equal((await diagnostic()).save.editNote, 'Tracking new draft')
  await sync(draft)
  const b1 = await normal('b', 1)
  await sync(draft)
  const beforePair = (await stats()).drafts
  const [da, db] = Object.keys(beforePair).slice(-2)
  const a2 = await normal('a', 2)
  assert.deepEqual(rootOf(a1), rootOf(a2))
  const matchedA = (await diagnostic()).save
  assert.equal(matchedA.editNote, 'Matched body edit')
  assert.match(matchedA.details, /Updated same Gmail draft.*Apple UUID same/)
  const afterA = (await stats()).drafts
  assert.notEqual(afterA[da], beforePair[da])
  assert.deepEqual(afterA, { ...beforePair, [da]: afterA[da] })
  await retire(a1)
  await sync(draft)
  const retryEdit = draftRequest('b', 2)
  const b2 = await normal('b', 2)
  assert.deepEqual(rootOf(b1), rootOf(b2))
  await fetch(origin + '/__trialOldRevision')
  assert.equal(savedId(await exchange(retryEdit)), savedId(b2))
  await retire(b1)
  await retire(b1)
  const retired = await sync(draft)
  assert.equal(get(sub(sub(retired, 'Commands'), 'Delete'), 'ServerId'), savedId(b1))
  assert(!sub(sub(retired, 'Commands'), 'Add'))
  const afterB = await stats()
  assert.notEqual(afterB.drafts[db], beforePair[db])
  assert.deepEqual(afterB.drafts, { ...afterA, [db]: afterB.drafts[db] })
  assert.deepEqual(afterB.changes.slice(matching.changes.length), [
    'draft POST',
    'draft POST',
    'draft PUT',
    'draft PUT',
  ])
  assert(!JSON.stringify(await owner('health', { box })).match(/private-|62dcb0d523a2/))
  console.log(
    'PASS separate same-subject drafts, interleaved body edits, stable Gmail containers and no identifier exposure',
  )
  const a3 = await normal('a', 3)
  assert.deepEqual(rootOf(a1), rootOf(a3))
  await retire(a2)
  await sync(draft)
  const protectedCopies = await stats()
  const rejected = await exchange(upload(keys[draft], del(savedId(a3))))
  assert.equal(get(sub(sub(rejected, 'Responses'), 'Delete'), 'Status'), '6')
  keys[draft] = get(rejected, 'SyncKey')
  await normal('a', 4)
  assert.match((await diagnostic()).save.editNote, /Ambiguous draft history/)
  await sync(draft)
  await normal('b', 3, 'To: private-recipient@example.org\n')
  assert.match((await diagnostic()).save.editNote, /Saved separately.*recipients changed/)
  await sync(draft)
  await normal('b', 4)
  assert.match((await diagnostic()).save.editNote, /Ambiguous draft history/)
  await normal('c', 1)
  await setting({ drafts: false })
  assert.equal(await diagnostic(), undefined)
  await setting({ drafts: true })
  await sync(draft)
  const beforeSending = await normal('c', 2)
  assert.equal((await diagnostic()).save.editNote, 'Tracking new draft')
  const separateCopies = await stats()
  assert.deepEqual(separateCopies.changes.slice(protectedCopies.changes.length), Array(5).fill('draft POST'))
  assert.deepEqual(Object.entries(separateCopies.drafts).slice(0, -5), Object.entries(protectedCopies.drafts))
  assert.equal(separateCopies.sent.length, 0)
  console.log(
    'PASS changed recipients, ambiguity, live draft deletion blocked, draft disable and re-enable isolation',
  )
  const enabled = await setting({ organize: true, drafts: true, send: 'self' })
  const editWithSending = async (previous, n) => {
    await sync(draft)
    const edited = await normal('c', n)
    assert.deepEqual(rootOf(previous), rootOf(edited))
    assert.equal((await diagnostic()).save.editNote, 'Matched body edit')
    assert.equal((await stats()).changes.at(-1), 'draft PUT')
    await retire(previous)
    await sync(draft)
    return edited
  }
  const duringSelf = await editWithSending(beforeSending, 3)
  const available = await a.capabilities()
  assert(available.get('MS-ASProtocolCommands').includes('SendMail'))
  assert(available.get('MS-ASProtocolVersions').includes('16.0'))
  assert(!(await b.capabilities()).get('MS-ASProtocolVersions').includes('16.0'))
  await denied({ ...opts, send: 'on' }, 409)
  assert(enabled.pilot.ready)
  assert.equal(enabled.pilot.send, 'self')
  assert.equal(enabled.pilot.sendStatus, undefined)
  const sendStatus = async () => (await owner('health', { box })).pilot.sendStatus
  await withProtocol(F('FolderSync', F('SyncKey', get(tree, 'SyncKey'))), {
    header: '16.0',
    headers: (h) => {
      for (const cmd of ['SendMail', 'SmartReply', 'SmartForward'])
        assert(h.get('MS-ASProtocolCommands').includes(cmd))
      assert(!h.has('X-MS-RP'))
    },
  })
  const settings = await request(S('Settings', S('UserInformation', S('Get'))))
  assert.equal(
    get(sub(sub(sub(sub(settings, 'UserInformation'), 'Get'), 'Accounts'), 'Account'), 'SendDisabled'),
    '0',
  )
  assert(get(await request(submit('not-self', raw('other@example.org'))), 'Status'))
  assert(
    get(
      await request(submit('wrong-from', Buffer.from(raw().toString().replace('One <one', 'One <bad')))),
      'Status',
    ),
  )
  assert.equal((await stats()).sent.length, 0)
  assert(get(await request(submit('off', raw())), 'Status'))
  const withCc = Buffer.from(raw().toString().replace('Subject:', 'Cc: copy@example.org\r\nSubject:'))
  assert(get(await request(submit('cc-blocked', withCc)), 'Status'))
  const blockedSend = await sendStatus()
  assert.equal(blockedSend.result, 'Blocked before Gmail · Cc present')
  assert.equal(blockedSend.acceptedAt, undefined)
  assert(!JSON.stringify(blockedSend).includes('@'))
  assert.equal((await owner('health', { box })).pilot.selfConfirmed, false)
  const first = submit('one', raw())
  const [top, ...bodyParts] = raw().toString().split('\r\n\r\n')
  const outgoingBody = bodyParts.join('\r\n\r\n')
  const phoneHeaders = top
    .replaceAll('\r\n', '\n')
    .replace('To: one@example.org', 'To: "Example, One" <one@example.org>')
  const iphone = submit(
    'one',
    Buffer.from(phoneHeaders + '\n\n' + outgoingBody),
    'SendMail',
    C('AccountId', '1'),
  )
  assert.equal(await withProtocol(iphone, { header: '16.0' }), null)
  const accepted = await sendStatus()
  assert.equal(accepted.version, '16.0')
  assert.equal(accepted.command, 'SendMail')
  assert.equal(accepted.result, 'Gmail accepted the submission')
  assert(accepted.time)
  assert.equal(accepted.acceptedAt, accepted.time)
  assert(!JSON.stringify(accepted).match(/Example|example.org|Sample|Hello|dGVzdA/))
  const submitted = (await stats()).sent[0].raw
  assert(submitted.startsWith('From: one@example.org\r\nTo: one@example.org\r\n'))
  assert.equal(submitted.slice(submitted.indexOf('\r\n\r\n') + 4), outgoingBody)
  console.log(
    'PASS iPhone LF send with quoted recipient, exact attachment bytes, private status and capability refresh',
  )
  assert.equal(await request(first), null)
  assert.equal((await stats()).sent.length, 1)
  assert.match((await sendStatus()).result, /Already accepted/)
  const withBcc = Buffer.from(raw().toString().replace('Subject:', 'Bcc: hidden@example.org\r\nSubject:'))
  assert(get(await request(submit('one', withBcc)), 'Status'))
  const sameId = await sendStatus()
  assert.equal(sameId.acceptedAt, accepted.time)
  assert.match(sameId.result, /Bcc present.*earlier request with this ID/)
  assert(get(await request(submit('unrelated', raw('other@example.org'))), 'Status'))
  const otherId = await sendStatus()
  assert.equal(otherId.acceptedAt, accepted.time)
  assert.equal(otherId.result, 'Blocked before Gmail · could not verify To as the connected address')
  assert(!JSON.stringify([sameId, otherId]).match(/@|unrelated|hidden|Sample/))
  assert.equal(await request(first), null)
  assert.equal((await stats()).sent.length, 1)
  assert.equal((await sendStatus()).acceptedAt, accepted.time)
  console.log(
    'PASS prior self-send stays confirmed after blocked requests, retry correlation and no duplicate send',
  )
  assert.equal((await owner('health', { box })).pilot.selfConfirmed, true)
  assert((await stats()).sent[0].raw.includes('dGVzdA=='))
  const source = C('Source', C('FolderId', inbox), C('ItemId', recent))
  assert.equal(await request(submit('reply', raw(), 'SmartReply', source)), null)
  assert.equal(await request(submit('forward', raw(), 'SmartForward', source)), null)
  const messages = (await stats()).sent
  assert.equal(messages[1].threadId, 'thread-recent')
  assert(messages[1].raw.includes('In-Reply-To: <source@example.org>'))
  assert(messages[2].raw.includes('forwarded.eml'))
  await fetch(origin + '/__trialFail')
  const retry = submit('retry', raw())
  assert(get(await request(retry), 'Status'))
  assert.match((await sendStatus()).result, /Submission unconfirmed/)
  assert(get(await request(retry), 'Status'))
  assert.match((await sendStatus()).result, /Previous attempt blocked or unconfirmed/)
  assert.equal((await stats()).sent.length, 4)
  console.log(
    'PASS MIME and attachment submission, self-only guard, identity, smart replies/forwards, retries and ambiguous submission suppression, mock transport only',
  )
  await setting({ organize: true, drafts: true, send: 'on' })
  assert.equal(await sendStatus(), undefined)
  await editWithSending(duringSelf, 4)
  console.log('PASS automatic draft matching survives self-only and full sending, without extra permissions')
  assert(get(await request(submit('not-self', raw('other@example.org'))), 'Status'))
  assert.equal(await request(submit('fresh', withCc, 'SmartReply', source)), null)
  assert.equal((await stats()).sent.length, 5)
  assert((await stats()).sent[4].raw.includes('Cc: copy@example.org'))
  assert.equal(get(await move(find(old, 'unlabelled'), archive, projects), 'Status'), '3')
  assert.deepEqual((await stats()).items.unlabelled, ['Label_1'])
  const create = A(
    'Add',
    A('ClientId', 'draft1'),
    A('ApplicationData', E('Subject', 'Draft'), B('Body', B('Type', 1), B('Data', 'sample'))),
  )
  const saved = sub(sub(await sync(draft, [create]), 'Responses'), 'Add')
  assert.equal(get(saved, 'Status'), '1')
  const newId = get(saved, 'ServerId')
  assert(newId)
  const before = (await stats()).changes.length
  await sync(draft, [change(newId, B('Body', B('Type', 4), { ...B('Data'), opaque: raw() }))])
  assert.equal((await stats()).changes.length, before + 1)
  assert.equal((await stats()).changes.at(-1), 'draft PUT')
  const again = await sync(draft, [
    change(newId, B('Body', B('Type', 4), { ...B('Data'), opaque: raw('later@example.org') })),
  ])
  assert(!sub(again, 'Responses'))
  assert.equal((await stats()).changes.length, before + 2)
  const incomplete = await sync(draft, [change(newId, B('Body', B('Type', 1), B('Data', 'partial')))])
  assert.equal(get(sub(sub(incomplete, 'Responses'), 'Change'), 'Status'), '6')
  assert.equal((await diagnostic()).save.result, 'Partial edit blocked')
  assert.equal((await stats()).changes.length, before + 2)
  await sync(inbox, [change(recent, E('Flag', E('Status', 2)))])
  assert((await stats()).items.recent.includes('STARRED'))
  await sync(inbox, [change(recent, E('Read', 1), E('Flag'))])
  assert.deepEqual((await stats()).items.recent, ['INBOX', 'Label_1', 'Label_2'])
  const moved = await move(recent, inbox, archive)
  assert.equal(get(moved, 'Status'), '3')
  assert(get(moved, 'DstMsgId'))
  assert.deepEqual((await stats()).items.recent, ['Label_1', 'Label_2'])
  // The other folder still has the old flags. A stale request must
  // receive the read update before the phone can remove this label.
  const stale = await sync(receipts, [del(find(nested, 'recent'))])
  assert.equal(get(sub(sub(stale, 'Responses'), 'Delete'), 'Status'), '6')
  assert.deepEqual((await stats()).items.recent, ['Label_1', 'Label_2'])
  await sync(receipts, [del(find(nested, 'recent'))])
  assert.deepEqual((await stats()).items.recent, ['Label_1'])
  await sync(inbox, [del(second)])
  assert.deepEqual((await stats()).items.second, ['INBOX'])
  await sync(inbox, [del(second)], [A('DeletesAsMoves', 1)])
  assert.deepEqual((await stats()).items.second, ['TRASH'])
  await sync(trash, [del(deleted)], [A('DeletesAsMoves', 1)])
  assert.deepEqual((await stats()).items.gone, ['TRASH'])
  assert.equal(get(await move(deleted, trash, inbox), 'Status'), '3')
  assert.deepEqual((await stats()).items.gone, ['INBOX'])
  console.log(
    'PASS Gmail draft create and replace, archive, labels, star, read, trash, restore, ambiguous and permanent delete blocked',
  )
  await sync(inbox)
  const waiting = request(
    P('Ping', P('HeartbeatInterval', 120), P('Folders', P('Folder', P('Id', inbox), P('Class', 'Email')))),
  )
  await new Promise((resolve) => setTimeout(resolve, 120))
  await fetch(origin + '/__trialNew')
  assert.equal(await push(audience, project, 600), 204)
  assert.equal(get(await waiting, 'Status'), '2')
  const arrivals = await sync(inbox)
  assert(find(all(sub(arrivals, 'Commands'), 'Add'), 'arrival'))
  const delivery = async () => (await owner('health', { box })).delivery
  const report = await owner('health', { box })
  const pings = report.events.filter((e) => e.action === 'Ping')
  assert.match(pings[0].note, /· signaled Inbox$/)
  assert.match(pings[1].note, /· watching Inbox$/)
  const log = report.delivery
  assert.deepEqual(
    log.slice(0, 3).map((e) => e.action),
    ['Inbox', 'Ping', 'Google push'],
  )
  assert.match(log[0].note, /1 added · 1 unread · Newest age/)
  assert(!log[0].note.includes('returned key'))
  assert.match(log[2].note, /1 new to Inbox snapshot · 1 unread/)
  assert(!JSON.stringify(log).includes('arrival'))
  assert(!JSON.stringify(log).includes(keys[inbox]))
  assert.equal((await owner('health', { box: b.box })).delivery, undefined)
  await sync(inbox)
  assert.match((await delivery())[0].note, /Mail returned key after/)
  console.log('PASS signed push, Inbox Ping, actual unread Add and subsequent phone key isolated per mailbox')
  assert.deepEqual((await owner('health', { box })).backup, receipt)
  await fetch(origin + '/__trialExpand')
  await setting({ limit: 100 })
  keys[inbox] = 0
  await sync(inbox)
  const window = []
  for (let i = 0; i < 60; i++) {
    const part = await sync(inbox)
    window.push(...all(sub(part, 'Commands'), 'Add').map((m) => get(m, 'ServerId')))
    if (!sub(part, 'MoreAvailable')) break
  }
  assert.equal(window.length, 36)
  assert.equal(new Set(window).size, 36)
  console.log(
    'PASS multi-folder convergence, 36 Inbox items independent of other folder limits and blocked Outbox retries after widening permissions',
  )
  // Rebuilding a stable Inbox keeps Archive and the hierarchy intact.
  const oldTree = await folders(get(tree, 'SyncKey'))
  const oldSync = keys[inbox]
  await owner('reload', { user })
  assert.equal(get(sub(await folders(get(oldTree, 'SyncKey')), 'Changes'), 'Count'), '0')
  const staleAfterReload = await request(
    A('Sync', A('Collections', A('Collection', A('SyncKey', oldSync), A('CollectionId', inbox)))),
  )
  assert.equal(get(sub(sub(staleAfterReload, 'Collections'), 'Collection'), 'Status'), '3')
  assert.equal((await owner('health', { box })).pilot.ready, false)
  const retained = (await owner('health', { box })).events
  assert.equal(retained.length, 50)
  assert(retained.every((e) => Object.keys(e).sort().join(',') === 'action,note,time'))
  await historyLimits()
  await exerciseInbox({ folder: inbox, a, owner, stats, origin })
  await setting({ mode: 'off' })
  assert.equal(get(sub(await folders(0), 'Changes'), 'Count'), '1')
  await request(submit('closed', raw()), 403)
  assert.equal((await stats()).sent.length, 5)
  await exerciseInbox({
    folder: '2',
    a,
    owner,
    stats,
    origin,
    notify: async () => assert.equal(await push(audience, project, 601), 204),
  })
  assert.deepEqual((await owner('health', { box })).backup, receipt)
  console.log('PASS trial Ping, new message sync, preserved unread backup, Inbox-only rollback')
}
