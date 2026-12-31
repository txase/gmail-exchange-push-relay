# Development notes

## Source map

| Path | Role |
| --- | --- |
| `src/index.ts`, `src/index.html` | HTTP routes, mailbox Durable Object, long-lived Ping, timers and the owner dashboard |
| `src/site.ts`, `src/access.ts`, `src/credentials.ts` | Pinned origin, passkeys, owner sessions and device logins |
| `src/codec.ts`, `src/tags.ts`, `src/mail.ts` | WBXML and ActiveSync command encoding, sync keys and message flags |
| `src/google.ts`, `src/inbox.ts`, `src/history.ts` | Google authorization, push verification, message retrieval and Inbox paging |
| `src/session.ts`, `src/folders.ts`, `src/actions.ts` | Folder synchronization and Gmail label operations |
| `src/find.ts`, `src/find-cache.ts`, `src/search-budget.ts`, `src/find-timing.ts` | Server search, preview reuse, quota estimates and timing |
| `src/body-text.ts`, `src/mime.ts` | Notification previews and streaming Base64 encoding |
| `src/transfer.ts`, `src/upload.ts` | Bounded request handling, streamed Gmail downloads and media uploads |
| `src/submit.ts`, `src/draft-*.ts` | Sending, MIME validation and matching draft revisions |
| `src/device-storage.ts` | Per-device folder views, search results and delivery history |
| `scripts/` | Local initialization, Cloudflare configuration, owner approval and Google Cloud setup |
| `test/` | Gmail simulators, protocol fixtures, local Worker and browser tests |

## Try it locally

Use Node.js 24, npm, Bash and Chromium. Set `CHROME_BIN` if Chromium is outside `/usr/bin/chromium`. Run `npm ci`, then `npm run dev`. Open [localhost:8787](http://localhost:8787) on the same computer, create a passkey and approve its public pairing ID from a second terminal.

```sh
npm run approve -- --local PAIRING_ID
```

Select **Check approval** and sign in. Only this local build answers on `localhost` or `127.0.0.1`. A deployed relay is built with its hostname and refuses every other origin. A real phone and Google callbacks require a public HTTPS deployment. The automated tests use isolated storage, virtual passkeys and simulated Google APIs. No Google or Cloudflare account is required for the tests.

## Verification

Use `npm run format:check` to check formatting. Run `npm run check` for TypeScript or `npm test` for the full suite. GitHub Actions runs the format check and the full suite on every pull request and on each push to the main branch. The local test entry point intercepts outbound Google requests. Always keep `src/index.ts` as the deployment entry point.

`node test/setup.mjs` simulates the interactive deployment, including a competing Worker appearing during setup. `node test/hosted.mjs` runs the production entry point locally at a simulated HTTPS `workers.dev` origin. Chromium exercises WebAuthn and a local service handles Google calls. It checks first owner enrollment, a signed setup probe, the OAuth redirect, watch, reloads during setup, signed Pub/Sub delivery and a simulated Exchange client syncing and listening for Inbox changes. Cloudflare edge filtering, live Google policy and phone notifications still need a real installation.

## Large transfers

The edge Worker forwards authenticated Sync and compose requests directly to the mailbox object. The object serializes uploads and buffers one request for validation and replay detection. The envelope allows 64 KiB of protocol overhead in addition to the 35 MiB MIME limit. Small messages use Gmail's JSON API. Messages over 256 KiB use streamed media uploads. Threaded replies carry the thread ID in a multipart upload. A transfer failure after submission keeps the receipt reserved.

The [50 MiB download budget](mail.md#attachments) is shared across a response. The relay decodes large Gmail downloads incrementally, including attachment data over 256 KiB and raw MIME above the 2 MiB buffer threshold. For a full single-message WBXML response, the size can remain unknown until the end. Multipart offsets, multiple results and explicit truncation can require a second Gmail read to measure a large MIME message accurately. A small preview stops after the first block past the requested length. File downloads use the size from Gmail's part metadata. The relay does not store attachment bytes in the database.

Run `node test/native-google.mjs` for the large-file checks in local workerd with a simulated Gmail endpoint. These include a 25 MiB binary attachment in an outgoing message, a 35 MiB outgoing MIME message, a 35 MiB attachment download and a 50 MiB incoming MIME message. Run `node test/attachments.mjs` for ranges, truncation and malformed streams. These tests establish relay behavior. A live Google account, client or Worker can impose additional limits.

## Submission receipts

`src/submit.ts` reserves a request ID and fingerprint before calling Gmail. This lets an exact retry reuse a confirmed result. A lost response can leave the request unconfirmed, in which case the relay blocks automatic resubmission. Check Gmail before retrying manually.

New submissions and newly blocked send IDs scan up to 64 `out:` entries at a time. Successful mailbox checks also scan at most once an hour, without an extra timer or Gmail request. The saved cursor advances past fresh entries and wraps at the end, so a long run of recent receipts cannot hide older ones. Cleanup deletes only receipts older than 30 days. Replay protection ends when the receipt is removed.

`node test/native-google.mjs` exercises cursor wraparound, expiry behind more than 256 fresh entries and replay against local SQLite. `npm test` also covers cleanup during normal mailbox checks.

## Search requests

`Find` returns up to 150 results. On a cold search the relay reads up to 12 previews for the first page and 24 on subsequent pages. A fully validated cached page can return up to 48. The older `Search` path returns up to 100 results in pages of four. These limits are independent of the Inbox window.

The relay estimates Gmail usage for Find and related downloads per mailbox. It counts usage over a rolling minute in five-second buckets and pauses before exceeding 4,800 units to leave room for normal sync. Other applications and mailbox activity can still trigger Google's own limits.

## Why Find uses direct Gmail reads

In eight paired tests on Cloudflare, the relay read the same metadata using five concurrent direct requests and a [Gmail batch](https://developers.google.com/workspace/gmail/api/guides/batch). Each test covered 16, 17, 19 or 21 requests, including one or two threads. Each size ran in both orders. All eight pairs matched. The second method was faster in every pair, so the first position is the more useful comparison for uncached searches.

| Mean metadata time per page | Direct | Batch |
| --- | ---: | ---: |
| First in the pair | 843 ms | 794 ms |
| Second in the pair | 440 ms | 293 ms |

The first-position difference was about 50 ms per eligible page. At four such pages that would save about 0.2 seconds. These are server measurements on one mailbox, excluding phone latency. Each inner request still consumes Gmail quota. The small observed gain did not justify a separate multipart parser, per-part error handling and retry policy.

## Search timing on an iPhone and in a replay

On one iPhone, a broad Inbox search took about 10 seconds before the change and 6–7 seconds afterward. These were estimates from watching Mail display results. The timing can vary with Gmail latency, the mix of conversations and how much mail the phone already has.

A separate local replay started with an empty preview cache and 150 synthetic matches. It requested successive 101-item ranges, simulated a 150 ms delay per Gmail call and compared each encoded ActiveSync result. All 150 results were byte-for-byte identical and arrived in the same order.

| Replay measurement | 12 per page, four concurrent reads | 12 then 24 per page, five concurrent reads |
| --- | ---: | ---: |
| Pages with results | 13 | 7 |
| Time to first page | 1.08 s | 0.76 s |
| Time through last page | 6.87 s | 4.73 s |
| Estimated Gmail units for Find | 2,378 | 2,375 |

The replay measured the combined effect of larger continuation pages, concurrent attachment checks and shared scheduling of thread and message reads. It excluded phone network time and later message downloads.

## Why the Sent copy can look read

A single Gmail ID can have [multiple labels](https://developers.google.com/workspace/gmail/api/guides/labels). When an unread self-send arrives in both Inbox and Sent, presenting both copies as unread can produce two iPhone alerts. [ActiveSync Ping](https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-ascmd/54540f3b-ab15-4856-8e21-dcebd4a7b495) tells Mail which watched folders changed. A client can also sync Sent directly.

[Z-Push](https://github.com/Z-Hub/Z-Push/blob/2.8.0/src/backend/imap/imap.php#L2646-L2660) and [SOGo](https://github.com/Alinto/sogo/blob/a3b820a95fea6b2bbc900d82839f024c38a5c449/ActiveSync/SOGoActiveSyncDispatcher.m#L3470-L3483) initialize outgoing copies as seen. This relay sets a display flag on the new Sent copy after checking the actual Gmail labels. The Inbox remains unread. Tests cover both delivery orders, retries, stars, manual sync and later read reversals. iOS controls the actual alerts.

## Sharing test results

Report the device OS, protocol version, steps, expected behavior and relevant redacted activity counts. Leave out real message text, identifiers, account names and credentials.
