# Mail Relay

**Get Gmail push in the mail app you prefer.** Mail Relay connects Gmail to clients that support Microsoft Exchange ActiveSync. After setup, you can receive, organize and send mail without the Gmail app or a Gmail browser tab. Each Gmail address gets its own Exchange account.

- **Hosting** — Use a Cloudflare account on Workers Free. You can use the included `mail-relay.<your-subdomain>.workers.dev` address. You don't need to buy a domain or change your mail records.
- **Clients** — Tested with Apple Mail on iPhone. Other clients need manual Exchange ActiveSync setup, Basic authentication over HTTPS and Direct Push (`Ping`). Compatibility varies. [Apple Mail on Mac](https://support.apple.com/guide/deployment/integrate-with-microsoft-exchange-dep158966b23/web) uses a different Exchange protocol. Add Gmail directly through **Internet Accounts → Google** on a Mac.
- **Privacy** — Experimental software for one owner. You operate the relay and authorize it to read, organize, draft and send mail with Google’s `gmail.modify` permission. Start with a test mailbox and review [what the relay can access](docs/privacy.md).

## Quick start

Use a computer with [Node.js 24 and npm](https://nodejs.org/), a passkey-capable browser, a Cloudflare account and a Google account that can create Cloud projects.

1. **Deploy to Cloudflare.** Download or clone this repository and run the command below in the project directory. Sign in to Cloudflare, select your account and press Enter for the free `workers.dev` address. Confirm the account and URL. Back up the three files the installer lists.

   ```sh
   npm ci && npm run setup
   ```

2. **Open the private dashboard link.** It can claim the new relay for 30 minutes. Keep it private. Create a passkey and sign in. You can close the terminal.
3. **Follow the dashboard.** It walks you through Google Cloud Shell, Google Auth Platform, Gmail consent and manual Exchange setup. It checks the Google push route, your web client file, Gmail access, Inbox sync and whether your app is listening. Start with a test mailbox.

Only the phone can confirm an alert appeared. On iPhone enable **Alerts** for the specific account, lock the phone and have a new message arrive. [Setup help](docs/google-and-iphone.md) · [Troubleshoot delivery](docs/mail.md#checking-delivery)

Already running Mail Relay? Follow the [update guide](docs/deployment.md#update-an-existing-installation). Keep the original keys, account and hostname. Review paired devices and pending Outbox items first. All linked devices with existing Gmail write consent gain sending and organization automatically. Older connections without that consent must reconnect through Google.

## Do I need a domain?

No. Cloudflare [provides HTTPS on workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/) for personal projects. The installer uses the subdomain assigned to your account. If you haven't chosen one yet, setup provides a dashboard link.

The automated tests exercise the `workers.dev` hostname locally with passkeys, simulated Google callbacks, signed push and ActiveSync. Live iPhone testing used a custom domain. Cloudflare applies Browser Integrity Check on `workers.dev` and recommends a [custom domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) for production. If your client or Google requires a domain you control, use an unused hostname on an active Cloudflare zone during setup. [Hostname details](docs/deployment.md#choose-a-hostname)

## Will it fit on Workers Free?

Ordinary personal use should generally fit. In one 24-hour sample, the relay used about **4% of Worker requests, 5% of Durable Object duration and 12% of database writes** available on Free. Your other Workers share the allowances. Large attachments, frequent folder syncs, retries and extra devices can increase usage. [Usage and limits](docs/deployment.md#free-tier-budget)

Google Cloud has separate quotas and billing rules. The setup script does not link a billing account. Google's External **Testing** grants for Gmail usually expire after seven days. **Personal** mode avoids that test expiry and permanently limits the project to one Google account.

## How it works

```mermaid
flowchart LR
  G[Gmail] -->|Watch| P[Google Pub/Sub]
  P -->|Signed notification| W[Cloudflare Worker]
  W <-->|Hibernating WebSocket| M[Mailbox Durable Object]
  M <-->|Gmail API| G
  I[Mail app] <-->|ActiveSync Ping and Sync| W
```

The Worker holds the client's long-running Ping while the mailbox object can sleep. A Google notification prompts the relay to check Gmail and signal a change. The app fetches messages with Sync and decides when to show an alert.

## Features and limits

| Area | Behavior |
| --- | --- |
| Inbox | Push, read status and attachments. The initial 36-message window can grow to 500 when the relay detects Apple Mail's scrolling pattern. |
| Accounts | Up to eight Gmail accounts with an appropriate Google project. Use a separate app password per device and mailbox. |
| Organization | Two-way read status, stars, archive, moves, Trash and Gmail labels. |
| Compose | Draft saves, sending, replies and forwarding from the connected Gmail address. |
| Search | Server searches can reach older mail beyond the sync window. Find returns up to 150 matches. |
| Attachments | Up to 6 MiB per Gmail attachment or raw MIME message, subject to response budgets and encoding overhead. |
| Unsupported | Calendar, contacts, permanent deletion and full Exchange compatibility. |

See [mail behavior and troubleshooting](docs/mail.md) and [local development](docs/development.md). Share the source from GitHub and keep your installation directory private.
