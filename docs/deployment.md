# Deploy your own relay

Use a fresh checkout for a new installation. The installer deploys one Worker named `mail-relay`, two SQLite-backed Durable Object classes and an authentication rate limiter. You don't need a separate database, storage bucket or paid plan.

## Choose a hostname

| Choice | What to do |
| --- | --- |
| Cloudflare's free hostname | Press Enter. Setup looks up your account's subdomain and builds `https://mail-relay.<subdomain>.workers.dev`. If the subdomain is missing, follow the printed link to Workers & Pages, choose one and rerun setup. |
| Your own domain | Enter an unused hostname such as `relay.example.com` and the active Cloudflare zone that contains it, such as `example.com`. Wrangler creates the Custom Domain and arranges HTTPS. Decline any prompt to replace existing DNS records. No MX changes are needed. |

Choose a stable hostname before pairing. Passkeys, [Google redirect URIs](https://developers.google.com/identity/protocols/oauth2/web-server#uri-validation), the signed [Pub/Sub audience](https://cloud.google.com/pubsub/docs/push) and client settings depend on that exact origin. Use a hostname assigned to you. Changes later can lock you out. If your Google app needs [domain verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/brand-verification), choose a domain you can verify.

Cloudflare [supports personal projects on workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/). Its Browser Integrity Check may reject automated clients with error 1010 and can't be disabled there. Use a custom domain if needed. The relay checks its own credentials. Interactive login pages or browser challenges in front of the ActiveSync or Pub/Sub endpoints will block delivery.

## Install

1. Use Node.js 24 with npm on a trusted computer. In [Cloudflare Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages), check the **Workers** plan. The website's plan is separate.
2. In a terminal at the repository root, run `npm ci` and then `npm run setup`. If prompted, sign in through Wrangler's browser flow. If you have multiple accounts, select the number for the intended account.
3. Choose the hostname. Verify the account ID and complete URL and enter `y` to deploy. Setup uses your Wrangler login for read-only account and availability checks. It stops if the name is taken or the lookup fails. It generates keys, runs a Wrangler dry run, checks the name again and deploys with the keys as Worker secrets.
4. Keep a private backup of `wrangler.deploy.jsonc`, `.wrangler/enroll` and `.wrangler/production.json`. The latter two contain secrets. Never share the installation directory or commit these files.
5. Open the private HTTPS link from the installer within 30 minutes. Anyone with that link can claim this new relay while it is valid. Keep the link and terminal output private. Choose **Create passkey**, then **Sign in with passkey**. Enrollment closes with the first approval. Store the passkey somewhere recoverable. There is no password reset.
6. Continue in the dashboard. It checks Google and Exchange setup as you go. [Detailed steps](google-and-iphone.md) cover Google's console and iPhone settings. For later visits use the plain relay URL.

## Interrupted setup

- **Before deployment** — Rerun `npm run setup` with the same destination. It reuses matching local keys if the Worker is still absent. If key files are incomplete, restore the matching backup.
- **Worker already exists** — Check the account, Worker, deployment and domain in Workers & Pages. If setup completed the upload and HTTPS is ready, continue pairing. If only the domain failed, verify the deployment is yours, resolve the conflict and follow the update procedure with the original files. Never initialize new keys over an existing relay.
- **Lost or expired setup link before first approval** — Open the plain URL and create your passkey. If you already see a pairing ID, keep that page open. Run `npm run approve -- PAIRING_ID` in the original checkout within 30 minutes of passkey creation. Use only the public ID shown on your own screen. Choose **Check approval**, then sign in.
- **Interrupted Google setup** — Sign in again at the same URL. The dashboard remembers the pending project and whether its test arrived. It may ask you to import the web client file again. After creating a project in Google, use its ID with **Resume setup**.
- **Sign-in or permissions** — Check `npx wrangler whoami` and use `npx wrangler login` if needed. Allow Workers and Durable Object deployment and, for a custom domain, access to its zone. No billing changes are required by the installer.

## Update an existing installation

**Before upgrading from an older version**, check paired logins and remove any you no longer trust. Check for unsent messages in your mail app. Devices with existing Gmail write authorization can now send and organize mail immediately. Blocked send IDs stay blocked while the relay retains their receipts.

If Google previously granted only read access, add `https://www.googleapis.com/auth/gmail.modify` under **Data Access** for the existing Google project. Select **Reconnect Gmail** for that address after updating. Use the same Google account to keep device bindings. Mail may need a folder refresh. The old test inbox is retired.

Keep your hostname, account ID, Worker name, rate limit namespace, SQLite classes, migrations and Worker secrets. Back up the three installation files before updating the source. For a clean Git checkout on the main branch, run `git pull --ff-only`. For a downloaded copy, update the source while preserving those files. Review changes to `wrangler.jsonc` and reconcile them with your ignored deployment file. The checked-in file is for local development.

```sh
npm ci
npx wrangler whoami
npx wrangler deploy --config wrangler.deploy.jsonc --dry-run
npm run deploy
```

`npm run deploy` uses `wrangler.deploy.jsonc` and retains Worker secrets. Reserve `npm run setup` for new installations. Verify the signed-in dashboard, an open Ping and delivery of a new message. See [local verification](development.md#verification) for the automated checks. If upgrading an earlier private build, retain its original deployment directory, keys, bindings and instance-specific namespace IDs.

## Free tier budget

One personal installation on Workers Free recorded these approximate totals in a 24-hour window that included active phone testing. These are aggregate Cloudflare analytics for the relay, rounded for sizing. They exclude other projects, and analytics counts can differ from billing, especially for WebSockets.

| Metric | Observed in 24 hours | Free allowance per day |
| --- | ---: | ---: |
| Worker requests | 4,400 | 100,000 |
| Durable Object requests | 6,700 | 100,000 |
| Durable Object duration | 693 GB-s | 13,000 GB-s |
| SQLite rows read | 59,500 | 5,000,000 |
| SQLite rows written | 11,800 | 100,000 |

The Worker holds each pending HTTP Ping. The Durable Object uses a hibernatable WebSocket, so time spent idle and eligible for hibernation incurs no duration charge. A single object continuously active at 128 MB would use about 11,059 GB-s in a day. A connected phone does not require that much active time.

Watch **Workers & Pages** and **Durable Objects** analytics for errors, CPU, requests, duration, rows and storage. Daily quotas are shared across the Cloudflare account. Workers Free also limits an HTTP Worker invocation to 10 ms of CPU and 50 external subrequests. Large transfers can hit per-request limits even with daily allowance left. Reaching a limit can interrupt sync.

### Stored data

The SQLite storage allowance is **1 GB per Durable Object and 5 GB total** on Free. Stored bytes persist across daily quota resets. Each device maintains its own folder views. Each mailbox also keeps recent activity, sync metadata and receipts that help prevent duplicate submissions. Message bodies and attachment bytes pass through memory.

Receipts become eligible for cleanup after 30 days. New submissions and successful background checks gradually remove old receipts in batches. An idle relay can retain them longer. A small record of each issued username remains to prevent reuse. Storage depends on usage, so check it after adding devices or syncing more folders. [Privacy and retention](privacy.md#storage-and-revocation) covers what remains after revoking access.

### Google quotas

The [Gmail API](https://developers.google.com/workspace/gmail/api/reference/quota) has separate per-user and per-project limits. **Manage account → Last search** estimates the cost of the latest search. It excludes other mailbox operations. Google Cloud also meters [Pub/Sub](https://cloud.google.com/pubsub/pricing) separately. Check the quotas and billing settings of the Google project you chose.

See [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [Durable Object pricing and hibernation](https://developers.cloudflare.com/durable-objects/platform/pricing/) and [storage limits](https://developers.cloudflare.com/durable-objects/platform/limits/).
