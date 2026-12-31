# Gmail Exchange ActiveSync Mail Relay

**Get Gmail push in the iOS Mail app.** When you add a personal Gmail account through the Google option on iPhone, Apple Mail fetches new mail periodically. I wanted time-sensitive messages to arrive right away without having to use the Gmail app. This relay lets you add Gmail as a Microsoft Exchange account in Mail and receive push updates through Exchange ActiveSync.

- **Hosting** — Run the relay in your own Cloudflare account on Workers Free. Use the included `mail-relay.<your-account-subdomain>.workers.dev` address or your own domain.
- **Clients** — Tested with Apple Mail on iPhone. Other clients need manual Exchange ActiveSync setup, Basic authentication over HTTPS and Direct Push (`Ping`). On macOS, Mail uses a different Exchange protocol. Add Gmail through Google instead. The Mac can use IMAP IDLE while connected.

**AS-IS / NO WARRANTY.** I'm using this personally, but consider this project to be a personal project of mine that you can evaluate, fork, and use for your own purposes. I make no promises of functionality, fixes (of any kind), etc.

## Quick start

Use a computer with [Node.js 24 and npm](https://nodejs.org/), a passkey-capable browser, a Cloudflare account and a Google account that can create Cloud projects.

1. **Deploy to Cloudflare.** Download or clone this repository and run the command below in the project directory. Sign in to Cloudflare, select your account and press Enter for the free `workers.dev` address. Confirm the account and URL. Back up the three files the installer lists.

   ```sh
   npm ci && npm run setup
   ```

2. **Open the private dashboard link.** Anyone with the link can claim the new relay for 30 minutes. Create a passkey and sign in. After signing in, you can close the terminal.
3. **Follow the dashboard.** It walks you through Google Cloud Shell, Google Auth Platform, Gmail consent and manual Exchange setup. It checks the Google push route, your web client file, Gmail access, Inbox sync and whether your app is listening.

See the [deployment guide](docs/deployment.md) for updates and recovery, or [connect Gmail and your iPhone](docs/google-and-iphone.md) for the setup screens. Each device login can read, organize and send mail for its linked address. Review [account access and privacy](docs/privacy.md) before connecting.

## Do I need a domain?

No. Cloudflare [provides HTTPS on workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/) for personal projects. The installer uses the subdomain assigned to your account. If you haven't chosen one yet, setup provides a dashboard link.

## Will it fit on the Cloudflare Workers Free plan?

Ordinary personal use should generally fit. In one 24-hour sample of mine, the relay used about **4% of the daily Worker request allowance, 5% of Durable Object duration and 12% of database writes**. Those allowances are shared across your Cloudflare account.

Storage depends on the number of devices, synced folders and recent sends and draft saves. The relay keeps sync state and temporary receipts. It does not archive message bodies or attachments. Large transfers can still hit per-request limits. See the [usage figures and limits](docs/deployment.md#free-tier-budget).

Google applies separate [Gmail API quotas](https://developers.google.com/workspace/gmail/api/reference/quota) and [Pub/Sub pricing](https://cloud.google.com/pubsub/pricing). A burst of searches can temporarily delay new requests.

## How it works

```mermaid
flowchart LR
  G[Gmail] -->|Watch| P[Google Pub/Sub]
  P -->|Signed notification| W[Cloudflare Worker]
  W <-->|Hibernating WebSocket| M[Mailbox Durable Object]
  M <-->|Gmail API| G
  I[Mail app] <-->|ActiveSync Ping and Sync| W
```

The Worker holds the client's long-running Ping while the mailbox object can sleep. A Google notification prompts the relay to check Gmail and signal a change. The app fetches messages with Sync and decides when to show an alert. If you skip Pub/Sub during setup, the relay checks Gmail every 15 minutes and loses instant delivery.

## Features and limits

| Area | Behavior |
| --- | --- |
| Inbox | Push, read status and attachments. |
| Accounts | One address with Google Personal mode or up to eight with External. Use a separate app password for each device and address, up to 24 logins per relay. |
| Organization | Two-way read status, stars, archive, moves, Trash and Gmail labels. |
| Compose | Draft saves, sending, replies and forwarding from the connected Gmail address. |
| Search | Server searches can reach older mail beyond the sync window. Find returns up to 150 matches. |
| Attachments | Personal Gmail allows 25 MB of attachments combined per send. The relay accepts up to 35 MiB per complete outgoing MIME message and 50 MiB of downloads per response. [Details](docs/mail.md#attachments) |
| Unsupported | Calendar, contacts, permanent deletion and full Exchange compatibility. |

See [mail behavior and troubleshooting](docs/mail.md) and [local development](docs/development.md).

## License and security

Released under the [MIT License](LICENSE). To report a security problem, follow the [security policy](SECURITY.md).
