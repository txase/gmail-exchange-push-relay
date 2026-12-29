# Mail Relay

Get Gmail push notifications in Apple Mail on iPhone. Mail Relay runs on your own Cloudflare account and presents each connected Gmail mailbox as a separate Exchange ActiveSync account. The iPhone uses its built-in Mail app. No companion app is required.

**Status** — Experimental, single-owner software. Start with a disposable Gmail account. The relay handles private email and can change mailbox contents if you enable write access. Read [privacy and account access](docs/privacy.md) before deploying.

## How it works

```mermaid
flowchart LR
  G[Gmail] -->|Watch| P[Google Pub/Sub]
  P -->|Signed notification| W[Cloudflare Worker]
  W <-->|Hibernating WebSocket| M[Mailbox Durable Object]
  M <-->|Gmail API| G
  I[iPhone Mail] <-->|ActiveSync Ping and Sync| W
```

Apple Mail opens a long-lived Ping. The Worker holds the HTTP request while the mailbox object can hibernate. A Google notification prompts the relay to check what changed and wake the phone. Mail then asks for message data and decides whether to display an alert.

## Features and limits

| Area | Behavior |
| --- | --- |
| Inbox | Push, attachments, read status and a growing window of 36 to 500 messages. Scrolling is inferred from Mail's sync requests. |
| Accounts | Up to eight Gmail accounts per owner. One app password per device and mailbox. |
| Optional write access | Read and unread changes, stars, archive, moves, Trash, drafts and sending. Start with read-only access. |
| Folder trial | One paired phone per mailbox. Gmail labels, Sent, Drafts, Junk, search and other folders. |
| Attachments | Up to 6 MiB per Gmail attachment or raw MIME message, subject to response budgets and encoding overhead. |
| Unsupported | Calendar, contacts, permanent deletion and full Exchange compatibility. |

This design targets Workers Free. Traffic, attachments and sync frequency determine actual usage. Check both Cloudflare and Google quotas.

## Try it locally

Use Node.js 24, npm, Bash and Chromium. Set `CHROME_BIN` if Chromium is outside `/usr/bin/chromium`.

```sh
npm ci
npm test
npm run dev
```

Visit [localhost:8787](http://localhost:8787) on the same computer, create a passkey, then use the displayed pairing ID in a second terminal.

```sh
npm run approve -- --local PAIRING_ID
```

Select **Check approval** and sign in. Explore the synthetic mailbox first. Real iPhone sync and Google callbacks require a public HTTPS deployment. The automated tests use simulated Google APIs, isolated storage and a virtual passkey. They require no Google or Cloudflare account.

## Run your own relay

1. [Deploy on Cloudflare and approve your passkey](docs/deployment.md).
2. [Set up Google Cloud, connect Gmail and add the iPhone](docs/google-and-iphone.md).
3. [Configure folders, sending and read sync](docs/mail.md).

The [synthetic test guide](docs/experiments.md) covers paging and client behavior. The [implementation notes](docs/development.md) describe the source and verification workflow.

Share the repository URL or an archive from GitHub. Keep your local installation directory private.
