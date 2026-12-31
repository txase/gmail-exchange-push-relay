# Gmail Exchange ActiveSync Mail Relay

**Get Gmail push in the iOS Mail app.** Google doesn't support push email for iOS except through their own Gmail app. You want push email so you don't miss time-sensitive emails, but you're tired of the Gmail app's bugs. This relay enables you to set up your personal Gmail account as an "Exchange" Mail account in iOS. The relay runs in your Cloudflare account, fitting well within the free tier for the vast majority of personal email use.

- **Hosting** — Use a Cloudflare account on Workers Free. You can use the Cloudflare generated `mail-relay.<your-account-subdomain>.workers.dev` address. You can also use your own domain, but there's no requirement to do so.
- **Clients** — Tested with Apple Mail on iPhone. Other clients need manual Exchange ActiveSync setup, Basic authentication over HTTPS and support for Direct Push (`Ping`). Compatibility may vary. Note that on macOS the Mail app and Gmail support IMAP IDLE, so you don't need to and shouldn't use this relay.

**AS-IS / NO WARRANTY.** I'm using this personally, but consider this project to be a personal project of mine that you can evaluate, fork, and use for your own purposes. I make no promises of functionality, fixes (of any kind), etc.

## Quick start

Use a computer with [Node.js 24 and npm](https://nodejs.org/), a passkey-capable browser, a Cloudflare account and a Google account that can create Cloud projects.

1. **Deploy to Cloudflare.** Download or clone this repository and run the command below in the project directory. Sign in to Cloudflare, select your account and press Enter for the free `workers.dev` address. Confirm the account and URL. Back up the three files the installer lists.

   ```sh
   npm ci && npm run setup
   ```

2. **Open the private dashboard link.** It can claim the new relay for 30 minutes. Keep it private. Create a passkey and sign in. You can close the terminal.
3. **Follow the dashboard.** It walks you through Google Cloud Shell, Google Auth Platform, Gmail consent and manual Exchange setup. It checks the Google push route, your web client file, Gmail access, Inbox sync and whether your app is listening.

## Do I need a domain?

No. Cloudflare [provides HTTPS on workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/) for personal projects. The installer uses the subdomain assigned to your account. If you haven't chosen one yet, setup provides a dashboard link.

## Will it fit on the Cloudflare Workers Free plan?

Ordinary personal use should generally fit. In one 24-hour sample of mine, the relay used about **4% of Worker requests, 5% of Durable Object duration and 12% of database writes** of a day's worth of quota available on Free. The service state (e.g. database content) should be steady under 1 MiB in total size. Large attachments, frequent folder syncs, retries and extra devices can increase Worker usage, but do not increase stateful data usage. [Usage and limits](docs/deployment.md#free-tier-budget)

Google Cloud has separate quotas and billing rules, but relay functionality should easily fit within them. At worst case, Gmail imposes per-minute usage limits, so any overusage effects have a time limited duration.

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
| Inbox | Push, read status and attachments. |
| Accounts | Up to eight Gmail accounts with an appropriate Google project. Use a separate app password per device and mailbox. |
| Organization | Two-way read status, stars, archive, moves, Trash and Gmail labels. |
| Compose | Draft saves, sending, replies and forwarding from the connected Gmail address. |
| Search | Server searches can reach older mail beyond the sync window. Find returns up to 150 matches. |
| Attachments | Up to 6 MiB per Gmail attachment or raw MIME message, subject to response budgets and encoding overhead. |
| Unsupported | Calendar, contacts, permanent deletion and full Exchange compatibility. |

See [mail behavior and troubleshooting](docs/mail.md) and [local development](docs/development.md).
