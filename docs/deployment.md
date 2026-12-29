# Deploy your own relay

Use a Cloudflare account with Workers, SQLite-backed Durable Objects and an active DNS zone. Choose an unused hostname on that zone. This guide uses `relay.example.com` and `example.com` as placeholders. Use Node.js 24 and run the commands from the repository root.

## 1. Verify the destination

```sh
npm ci
npx wrangler login
npx wrangler whoami
```

Select the intended account ID. Confirm its plan under Workers & Pages and make sure it has no existing Worker called `mail-relay` if this is a new installation. A Worker with the same name in that account would be updated.

```sh
npm run configure -- relay.example.com example.com YOUR_CLOUDFLARE_ACCOUNT_ID
npx wrangler deploy --config wrangler.deploy.jsonc --dry-run
```

Review `wrangler.deploy.jsonc`. It contains the account ID, Worker name, custom domain, hostname used during the build and resource bindings. The hostname pins passkey verification, OAuth redirects and the Pub/Sub audience. The script only creates a local file. The first deployment registers the custom domain. Avoid existing DNS records and review any conflict reported by Wrangler.

The checked-in `wrangler.jsonc` is for local development. Keep the generated deployment file outside version control.

## 2. Initialize a new installation

**Run these commands only on a fresh installation.** An existing relay needs its original encryption keys and Durable Object migrations.

```sh
npm run init:keys
```

Back up `.wrangler/enroll` and `.wrangler/production.json` in secure storage before proceeding. They are unique to this installation. Protect the local directory and exclude it from archives.

```sh
npm run deploy:first
```

The first deployment installs the Worker secrets. Wait for the custom domain and HTTPS certificate to become active.

## 3. Pair the owner

Open your HTTPS address, choose **Create passkey**, verify the device and copy its public pairing ID. In the trusted checkout, confirm the origin and enter the 20-character ID within 30 minutes.

```sh
npm run approve -- PAIRING_ID
```

Select **Check approval** in the browser and sign in. Enrollment closes after the first approval. Keep a recoverable copy of the passkey. The relay has no owner password reset.

Continue with [Google and iPhone setup](google-and-iphone.md). You can use the synthetic mailbox to check Apple Mail before connecting Google.

## Update an existing installation

Keep your hostname, account ID, Worker name, rate limit namespace, SQLite classes, migrations and Worker secrets. Back up your local configuration. Review changes to `wrangler.jsonc` and reconcile them with your deployment file. The generator refuses to overwrite existing configuration.

```sh
npm ci
npm test
npx wrangler whoami
npx wrangler deploy --config wrangler.deploy.jsonc --dry-run
npm run deploy
```

Regular deployments retain Worker secrets. Do not run the first-install commands again. Check the signed-in dashboard, a pending Apple Mail Ping and the Cloudflare error counters. Monitor request volume, CPU, Durable Object duration, storage reads and writes.

If you are migrating an earlier private build, keep the original deployment directory and its keys. Configure the exact same hostname and bindings, compare the generated file against the deployed configuration and retain any instance-specific namespace IDs before upgrading.
