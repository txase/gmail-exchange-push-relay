# Mail Relay

**Get Gmail push in the mail app you prefer.** Mail Relay connects Gmail to clients that support Microsoft Exchange ActiveSync. After setup, you can receive and read mail without the Gmail app or a Gmail browser tab. Each Gmail address gets its own Exchange account.

- **Hosting** — Use a Cloudflare account on Workers Free. You can use the included `mail-relay.<your-subdomain>.workers.dev` address. You don't need to buy a domain or change your mail records.
- **Clients** — Tested with Apple Mail on iPhone. Other clients need manual Exchange ActiveSync setup, Basic authentication over HTTPS and Direct Push (`Ping`). Compatibility varies.
- **Privacy** — Experimental software for one owner. You operate the relay and authorize it to read mail and attachments. Start with a test mailbox and review [what the relay can access](docs/privacy.md).

## Quick start

Use a computer with [Node.js 24 and npm](https://nodejs.org/), a passkey-capable browser, a Cloudflare account and a Google account that can create Cloud projects. Download and unzip the source or clone this repository. In the project directory, run

```sh
npm ci
npm run setup
```

1. **Deploy.** Sign in to Cloudflare if prompted, select your account and press Enter for `workers.dev`. Review the account and full URL before confirming. The installer checks for an existing Worker, generates private keys, builds and deploys.
2. **Pair.** Open the printed URL, select **Create passkey** and enter your public pairing ID in the terminal. In the browser, choose **Check approval** and sign in. Back up the three files listed by setup privately.
3. **Connect Gmail.** Open **Gmail → Set up a dedicated Google Cloud project**. Choose **Personal** for just the creator's Google account or **External** if you may add more. Follow the [Google setup steps](docs/google-and-iphone.md) to create a web client and run the generated Cloud Shell script. Check **Authenticated Pub/Sub setup completed** after the script confirms push, save, then select **Connect Gmail**.
4. **Add Exchange.** Under **Mail app access**, select the Gmail address, create an app password and use the displayed server and login in your mail app. On iPhone choose **Microsoft Exchange → Configure Manually**. Open the Inbox and enable **Alerts** for that specific account.

To verify push, lock the phone and have a new message arrive. Refresh the dashboard and check for **Google push**, **Ping** and **Inbox** delivery. [Troubleshoot delivery](docs/mail.md#checking-delivery) if an alert is missing. Without Pub/Sub the relay polls every 15 minutes.

Already running Mail Relay? Follow the [update guide](docs/deployment.md#update-an-existing-installation). Keep the original keys, account and hostname.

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
| Optional writes | Read and unread changes, stars, archive, moves, Trash, drafts and sending. New connections are read-only. |
| Folder trial | One paired phone per mailbox. Gmail labels, Sent, Drafts, Junk and search. |
| Attachments | Up to 6 MiB per Gmail attachment or raw MIME message, subject to response budgets and encoding overhead. |
| Unsupported | Calendar, contacts, permanent deletion and full Exchange compatibility. |

See [mail settings](docs/mail.md), [synthetic tests](docs/experiments.md) and [local development](docs/development.md). Share the source from GitHub and keep your installation directory private.
