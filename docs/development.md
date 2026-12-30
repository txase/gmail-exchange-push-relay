# Development notes

## Source map

| Path | Role |
| --- | --- |
| `src/index.ts`, `src/index.html` | HTTP routes, mailbox Durable Object, long-lived Ping, timers and the owner dashboard |
| `src/site.ts`, `src/access.ts`, `src/credentials.ts` | Pinned origin, passkeys, owner sessions and device logins |
| `src/codec.ts`, `src/tags.ts`, `src/mail.ts` | WBXML and ActiveSync command encoding, sync keys and message flags |
| `src/google.ts`, `src/inbox.ts`, `src/history.ts` | Google authorization, push verification, message retrieval and Inbox paging |
| `src/pilot.ts`, `src/folders.ts`, `src/actions.ts` | Folder synchronization and Gmail label operations |
| `src/submit.ts`, `src/draft-*.ts` | Sending, MIME validation and matching draft revisions |
| `src/scroll.ts`, `src/compare.ts`, `src/paging.ts` | Optional synthetic paging experiments |
| `scripts/` | Local initialization, Cloudflare configuration, owner approval and Google Cloud setup |
| `test/` | Gmail simulators, protocol fixtures, local Worker and browser tests |

## Try it locally

Use Node.js 24, npm, Bash and Chromium. Set `CHROME_BIN` if Chromium is outside `/usr/bin/chromium`. Run `npm ci`, then `npm run dev`. Open [localhost:8787](http://localhost:8787) on the same computer, create a passkey and approve its public pairing ID from a second terminal.

```sh
npm run approve -- --local PAIRING_ID
```

Select **Check approval** and sign in. Explore the synthetic mailbox first. A real phone and Google callbacks require a public HTTPS deployment. The automated tests use isolated storage, virtual passkeys and simulated Google APIs. No Google or Cloudflare account is required for the tests.

## Verification

Use `npm run format:check` to check formatting. Run `npm run check` for TypeScript or `npm test` for the full suite. Run `node test/local.mjs --alarm` to include the slower timer test. The local test entry point intercepts outbound Google requests. Always keep `src/index.ts` as the deployment entry point.

`node test/setup.mjs` simulates the interactive deployment, including a competing Worker appearing during setup. `node test/hosted.mjs` runs the production entry point locally at a simulated HTTPS `workers.dev` origin. Chromium exercises WebAuthn and a local service handles Google calls. It checks first owner enrollment, a signed setup probe, the OAuth redirect, watch, reloads during setup, signed Pub/Sub delivery and a simulated Exchange client syncing and listening for Inbox changes. Cloudflare edge filtering, live Google policy and phone notifications still need a real installation.

The synthetic attachment PDF is checked in. Regenerating it with `python3 scripts/fixture.py` requires ReportLab and pypdf. Neither is required at runtime.

## Why the Sent copy can look read

A single Gmail ID can have [multiple labels](https://developers.google.com/workspace/gmail/api/guides/labels). When an unread self-send arrives in both Inbox and Sent, presenting both copies as unread can produce two iPhone alerts. [ActiveSync Ping](https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-ascmd/54540f3b-ab15-4856-8e21-dcebd4a7b495) tells Mail which watched folders changed. A client can also sync Sent directly.

[Z-Push](https://github.com/Z-Hub/Z-Push/blob/2.8.0/src/backend/imap/imap.php#L2646-L2660) and [SOGo](https://github.com/Alinto/sogo/blob/a3b820a95fea6b2bbc900d82839f024c38a5c449/ActiveSync/SOGoActiveSyncDispatcher.m#L3470-L3483) initialize outgoing copies as seen. This relay sets a display flag on the new Sent copy after checking the actual Gmail labels. The Inbox remains unread. Tests cover both delivery orders, retries, stars, manual sync and later read reversals. iOS controls the actual alerts.

## Sharing test results

Report the device OS, protocol version, steps, expected behavior and relevant redacted activity counts. Leave out real message text, identifiers, account names and credentials.
