import { pagingReplay, phonePull } from './paging.mjs'
import assert from 'node:assert/strict'
import { encode, decode, get, sub, all, page as codepage } from '../src/codec.ts'
import { A, B, F, G, P, I, M, newClient } from '../src/mail.ts'
import { markComparison, compareEvent } from '../src/compare.ts'
import { beginScroll, scrollPage } from '../src/scroll.ts'

export async function scrolling({ origin, page, post, headers, login, user, password, alt }) {
  assert.equal(new URL(origin).hostname, 'localhost')
  const state = async () => (await fetch(origin + '/api/status', { headers })).json()
  const status = async () => (await state()).scroll
  const raw = async (n, first = false) => {
    const r = await login(
      first ? user : alt.user,
      first ? password : alt.password,
      first ? 'RELAYTEST01' : 'Other',
      n?.name ?? 'Sync',
      n ? encode(n) : undefined,
    )
    assert.equal(r.status, 200, n?.name)
    return decode(new Uint8Array(await r.arrayBuffer()))
  }
  const folders = (k, first = false) => raw(F('FolderSync', F('SyncKey', k)), first)
  const payload = { user: alt.user, mode: 'start' }
  assert.equal((await post('scroll', payload, { origin })).status, 401)
  assert.equal((await post('scroll', payload, { ...headers, origin: 'https://example.org' })).status, 403)
  assert.equal((await post('scroll', { ...payload, user }, headers)).status, 400)
  assert.equal(await status(), null)
  const before = (await state()).messages
  const ping = raw(
    P('Ping', P('HeartbeatInterval', 120), P('Folders', P('Folder', P('Id', 2), P('Class', 'Email')))),
  )
  for (let i = 0; i < 50; i++) {
    if ((await state()).listeners.length) break
    await new Promise((r) => setTimeout(r, 30))
  }
  await page.click('#refresh')
  await page.waitForSelector('#scroll-start')
  assert.equal(await page.locator('#scroll-phone option').count(), 1)
  assert.equal(await page.inputValue('#scroll-phone'), alt.user)
  await page.click('#scroll-start')
  await page.waitForSelector('#scroll-live')
  assert.equal(get(await ping, 'Status'), '7')
  assert.equal((await post('scroll', payload, headers)).status, 409)
  assert.equal(get(await raw(null), 'Status'), '12')
  const other = await folders('0', true)
  assert.equal(get(sub(other, 'Changes'), 'Count'), '4')
  const tree = await folders('1')
  const add = sub(sub(tree, 'Changes'), 'Add')
  const f = get(add, 'ServerId')
  const version = get(tree, 'SyncKey')
  assert.match(f, /^t[0-9a-f]+$/)
  assert.equal(get(add, 'DisplayName'), 'Scroll Test')
  assert.equal(get(add, 'Type'), '12')
  assert.equal(get(sub(tree, 'Changes'), 'Count'), '1')
  assert.equal(get(sub(await folders('0'), 'Changes'), 'Count'), '5')
  assert.equal(get(sub(await folders(version), 'Changes'), 'Count'), '0')
  const query = (key, filter = 3, limit = 50, ...commands) =>
    A(
      'Sync',
      A(
        'Collections',
        A(
          'Collection',
          A('SyncKey', key),
          A('CollectionId', f),
          A('WindowSize', limit),
          A('Options', A('FilterType', filter), B('BodyPreference', B('Type', 1), B('TruncationSize', 8192))),
          ...commands,
        ),
      ),
    )
  const col = (r) => sub(sub(r, 'Collections'), 'Collection')
  assert.equal(get(col(await raw(query(0), true)), 'Status'), '12')
  let key = get(col(await raw(query(0))), 'SyncKey')
  const estimate = await raw(
    G('GetItemEstimate', G('Collections', G('Collection', G('CollectionId', f), A('SyncKey', key)))),
  )
  assert.equal(get(sub(sub(estimate, 'Response'), 'Collection'), 'Estimate'), '120')
  const step = async (request) => {
    const c = col(await raw(request))
    assert.equal(get(c, 'Status'), '1')
    key = get(c, 'SyncKey')
    return c
  }
  const first = query(key)
  const one = await step(first)
  assert.deepEqual(await step(first), one)
  const rows = (c) => all(sub(c, 'Commands'), 'Add')
  const firstId = get(rows(one)[0], 'ServerId')
  const items = rows(one)
  assert.equal(items.length, 12)
  assert.equal(get(sub(sub(items[0], 'ApplicationData'), 'Body'), 'Truncated'), '1')
  for (let i = 1; i < 10; i++) {
    const c = await step(i === 1 ? null : query(key))
    assert.equal(!!sub(c, 'MoreAvailable'), i < 9)
    items.push(...rows(c))
  }
  assert.equal(items.length, 120)
  assert.equal(new Set(items.map((x) => get(x, 'ServerId'))).size, 120)
  for (const [i, m] of items.entries()) {
    const app = sub(m, 'ApplicationData')
    assert.equal(get(app, 'Subject'), 'Scroll ' + String(i + 1).padStart(3, '0') + ' of 120')
    assert.equal(get(app, 'Read'), '1')
    if (i)
      assert.equal(
        Date.parse(get(sub(items[i - 1], 'ApplicationData'), 'DateReceived')) -
          Date.parse(get(app, 'DateReceived')),
        3600000,
      )
  }
  const after = await status()
  assert.equal(after.pages, 10)
  assert.equal(after.firstMinute, 120)
  assert.equal(after.furthest, 120)
  assert.equal(after.filter, 3)
  assert(after.samples.some((s) => s.replay))
  assert(!after.device && !after.folder)
  const command = (name) => A(name, A('ServerId', firstId))
  const fetched = await step(query(key, 3, 40, A('Commands', command('Fetch'), command('Delete'))))
  assert.equal(get(sub(sub(fetched, 'Responses'), 'Delete'), 'Status'), '6')
  const full = sub(sub(sub(sub(fetched, 'Responses'), 'Fetch'), 'ApplicationData'), 'Body')
  assert.match(get(full, 'Data'), /End of test message 001/)
  const result = await raw(I('ItemOperations', I('Fetch', A('CollectionId', f), A('ServerId', firstId))))
  assert.equal(get(sub(sub(result, 'Response'), 'Fetch'), 'Status'), '1')
  const move = await raw(
    M('MoveItems', M('Move', M('SrcFldId', f), M('SrcMsgId', firstId), M('DstFldId', '2'))),
  )
  assert.notEqual(get(sub(move, 'Response'), 'Status'), '3')
  assert.equal((await status()).fetches, 2)
  const shrink = await step(query(key, 1, 5))
  assert.equal(all(sub(shrink, 'Commands'), 'SoftDelete').length, 5)
  for (let i = 0; i < 8; i++) await step(query(key, 1))
  assert.equal((await status()).current, 24)
  assert.equal((await status()).available, 24)
  for (let i = 0; i < 4; i++) await step(query(key, 2))
  assert.equal((await status()).current, 72)
  assert.equal((await status()).available, 72)
  assert.equal(get(col(await raw(query('99999'))), 'Status'), '3')
  assert.deepEqual((await state()).messages, before)
  const Q = codepage(15)
  const search = Q('Search', Q('Store', Q('Name', 'Mailbox'), Q('Query', Q('FreeText', 'hidden query'))))
  assert.equal((await login(alt.user, alt.password, 'Other', 'Search', encode(search))).status, 403)
  assert(!JSON.stringify(await status()).includes('hidden query'))
  await page.click('#scroll-read')
  await page.waitForFunction(() => document.querySelector('#scroll-high').textContent === '120 / 120')
  await page.click('#scroll-copy')
  await page.waitForFunction(() => window.copied.includes('Scroll Test'))
  const copy = await page.evaluate(() => window.copied)
  assert.match(copy, /First 60s: 120/)
  assert.match(copy, /109–120/)
  assert.match(copy, /filter 3 Days/)
  assert.match(copy, /Demo Search attempt/)
  assert(!copy.includes('hidden query'))
  assert.match(copy, /Observed for/)
  assert(![alt.user, alt.password, firstId, 'Other', f, 'Synthetic message'].some((x) => copy.includes(x)))
  await page.click('#scroll-details summary')
  for (const width of [320, 390, 1250]) {
    await page.setViewportSize({ width, height: 844 })
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      'Scroll report width ' + width,
    )
  }
  // Add comparison recording to an existing, settled folder without
  // replacing the sync key or triggering a new hierarchy request.
  for (let i = 0; i < 4; i++) await step(query(key, 1, 25))
  const beforeCompare = await status()
  assert.equal(beforeCompare.current, 24)
  assert(!beforeCompare.comparison)
  const round = async (mode, who = alt.user) => (await post('scroll', { user: who, mode }, headers)).status
  assert.equal(await round('bottom'), 409)
  await page.click('#round-top')
  await page.waitForSelector('#round-bottom')
  assert.equal(await round('top'), 409)
  assert.equal(await round('bottom', user), 409)
  const stable = key
  const pull = query(key, 1, 25, A('GetChanges', 1))
  for (let i = 0; i < 3; i++) await step(pull)
  assert.equal(key, stable)
  assert.equal((await status()).comparison.top.samples.length, 3)
  await page.click('#round-bottom')
  await page.waitForSelector('#round-finish')
  for (let i = 0; i < 3; i++) {
    await step(pull)
    await step(query(key, 1, 25, A('GetChanges')))
  }
  await step(null)
  await step(
    query(
      key,
      1,
      25,
      A(
        'Commands',
        A('Change', A('ServerId', firstId), A('ApplicationData', B('Body', B('Data', 'not-for-report')))),
      ),
    ),
  )
  assert.equal(key, stable)
  await page.click('#round-finish')
  await page.waitForSelector('#round-copy')
  await page.click('#round-copy')
  await page.waitForFunction(() => window.copied.includes('Refresh comparison'))
  const text = await page.evaluate(() => window.copied)
  assert.match(text, /GetChanges=1/)
  assert.match(text, /GetChanges=empty/)
  assert.match(text, /empty request/)
  assert.match(text, /FilterType=1/)
  assert.match(text, /WindowSize=25/)
  assert.match(text, /TruncationSize=8192/)
  const { comparison } = await status()
  assert.deepEqual(
    comparison.top.samples.map((x) => x.kind),
    [0, 0, 0],
  )
  assert.deepEqual(
    comparison.bottom.samples.map((x) => x.kind),
    [0, 1, 0, 1, 0, 1, 2, 3],
  )
  for (const secret of [
    alt.user,
    alt.password,
    f,
    firstId,
    'not-for-report',
    'hidden query',
    'Synthetic message',
  ]) {
    assert(!text.includes(secret))
    assert(!JSON.stringify(comparison).includes(secret))
  }
  await step(pull)
  assert.deepEqual((await status()).comparison, comparison)
  await page.setViewportSize({ width: 320, height: 844 })
  await page.click('#round-details summary')
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
  assert.deepEqual((await state()).messages, before)
  console.log(
    'PASS two comparison rounds, explicit vs implicit fields, stable keys, isolation, mobile layout and report privacy',
  )
  pagingReplay()
  await page.click('#paging-start')
  await page.waitForSelector('#paging-active')
  assert.equal(await round('paging'), 409)
  assert.equal(await round('top'), 409)
  const pagedTree = await folders(version)
  const pagingFolder = sub(sub(pagedTree, 'Changes'), 'Add')
  const pf = get(pagingFolder, 'ServerId')
  const pv = get(pagedTree, 'SyncKey')
  assert.equal(get(pagingFolder, 'DisplayName'), 'Paging Test')
  assert.notEqual(pf, f)
  assert.equal(get(sub(pagedTree, 'Changes'), 'Count'), '1')
  assert.equal(pv, version + pf)
  assert.deepEqual(await folders(version), pagedTree)
  assert.equal(get(sub(await folders(0), 'Changes'), 'Count'), '6')
  assert.equal(get(sub(await folders(0, true), 'Changes'), 'Count'), '4')
  assert.equal(get(sub(await folders(pv), 'Changes'), 'Count'), '0')
  const getPage = async (k, other = false) =>
    col(await raw(A('Sync', A('Collections', phonePull(pf, k))), other))
  assert.equal(get(await getPage(0, true), 'Status'), '12')
  let pk = get(await getPage(0), 'SyncKey')
  const added = []
  for (let i = 0; i < 3; i++) {
    const c = await getPage(pk)
    pk = get(c, 'SyncKey')
    assert.equal(get(c, 'Status'), '1')
    assert.equal(rows(c).length, 12)
    assert.equal(!!sub(c, 'MoreAvailable'), i < 2)
    added.push(...rows(c))
  }
  assert.equal(new Set(added.map((x) => get(x, 'ServerId'))).size, 36)
  const last = sub(added.at(-1), 'ApplicationData')
  assert.equal(get(last, 'Read'), '1')
  assert.equal(get(last, 'Subject'), 'Page 036 of 072')
  assert.equal(get(sub(last, 'Body'), 'Truncated'), '0')
  const fetchPage = await raw(
    I('ItemOperations', I('Fetch', A('CollectionId', pf), A('ServerId', get(added[0], 'ServerId')))),
  )
  assert.equal(get(sub(sub(fetchPage, 'Response'), 'Fetch'), 'Status'), '1')
  const pgEstimate = await raw(
    G('GetItemEstimate', G('Collections', G('Collection', G('CollectionId', pf), A('SyncKey', pk)))),
  )
  assert.equal(get(sub(sub(pgEstimate, 'Response'), 'Collection'), 'Estimate'), '0')
  for (let i = 0; i < 2; i++) assert.equal(get(await getPage(pk), 'SyncKey'), pk)
  const delay = (ms) => new Promise((r) => setTimeout(r, ms))
  await delay(15200)
  assert.equal(get(await getPage(pk), 'SyncKey'), pk)
  await delay(175)
  const promoted = await getPage(pk)
  assert.equal(rows(promoted).length, 12)
  assert(!sub(promoted, 'MoreAvailable'))
  assert.equal(get(sub(rows(promoted)[0], 'ApplicationData'), 'Subject'), 'Page 037 of 072')
  assert.equal(get(sub(rows(promoted).at(-1), 'ApplicationData'), 'Subject'), 'Page 048 of 072')
  assert.deepEqual(await getPage(pk), promoted)
  await page.click('#paging-read')
  await page.waitForFunction(() => document.querySelector('#paging-status').textContent.includes('48 items'))
  await page.click('#paging-copy')
  await page.waitForFunction(() => window.copied.includes('Paging Test'))
  const report = await page.evaluate(() => window.copied)
  assert.match(report, /Pair \d+ ms · allow through 48/)
  assert.match(report, /Sent 37–48/)
  assert(![alt.user, alt.password, pf, f, 'Other', 'Read-only paging'].some((x) => report.includes(x)))
  await page.click('#paging-details summary')
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
  page.once('dialog', (d) => d.accept())
  await page.click('#paging-stop')
  await page.waitForSelector('#paging-start')
  const unpaged = await folders(pv)
  assert.equal(get(sub(sub(unpaged, 'Changes'), 'Delete'), 'ServerId'), pf)
  assert.equal(get(unpaged, 'SyncKey'), version)
  assert.equal(get(sub(unpaged, 'Changes'), 'Count'), '1')
  assert.deepEqual((await status()).comparison, comparison)
  assert.deepEqual((await state()).messages, before)
  console.log(
    'PASS synthetic paging controls, device isolation, delivery, pause, timed pair, retry, full short bodies, report and independent teardown',
  )
  page.once('dialog', (d) => d.accept())
  await page.click('#scroll-stop')
  await page.waitForSelector('#scroll-start')
  assert.equal(await status(), null)
  const end = await folders(version)
  assert.equal(get(sub(sub(end, 'Changes'), 'Delete'), 'ServerId'), f)
  assert.equal(get(end, 'SyncKey'), '1')
  assert.equal(get(sub(await folders(0), 'Changes'), 'Count'), '4')
  assert.deepEqual((await state()).messages, before)

  // A second page arriving after a pause must not inflate the early total.
  const run = beginScroll('simulated', 'phone')
  const client = newClient()
  const runPage = (k) =>
    scrollPage(run, client, A('Collection', A('SyncKey', k), A('CollectionId', run.folder)), 0)
  runPage(0)
  runPage(1)
  run.first -= 61000
  runPage(2)
  assert.equal(run.firstMinute, 12)
  assert.equal(run.furthest, 24)
  assert(markComparison(run, 'top', 100))
  assert(!compareEvent(run, 'Ping', 120100))
  assert(markComparison(run, 'bottom', 120200))
  for (let i = 0; i < 60; i++) compareEvent(run, 'Ping', 120300 + i)
  assert.equal(run.comparison.bottom.samples.length, 48)
  assert(run.comparison.bottom.capped)
  assert(markComparison(run, 'finish', 120600))
  assert(!compareEvent(run, 'Ping', 120601))
  const small = scrollPage(
    run,
    client,
    A('Collection', A('SyncKey', 3), A('CollectionId', run.folder), A('WindowSize', 4)),
    0,
  )
  assert.equal(rows(small).length, 4)
  assert.equal(rows(runPage(4)).length, 4)
  assert.equal(rows(runPage(5)).length, 4)
  console.log(
    'PASS paired demo-only scroll test, Ping rediscovery, 120 unique items, page replay, filter changes, body fetches, timeline, mobile copy and cleanup',
  )
}
