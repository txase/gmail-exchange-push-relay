# Privacy and account access

The operator controls infrastructure that can process email content and OAuth credentials. Deploy this in a Cloudflare account you control. Do not give strangers access to your relay or enter Google credentials into a third-party copy.

## Authentication and operations

Google grants [`gmail.modify`](https://developers.google.com/workspace/gmail/api/auth/scopes) once per connected account. Every device with a valid login for that address can read mail and attachments, apply and remove labels, move messages to Trash, save drafts and send mail. The relay has no permanent-delete command. Gmail can automatically remove messages from Trash. Revoke devices you no longer use.

- The installer prints a private, single-use link for the first passkey. It contains a random 32-byte value in the URL fragment. The Worker receives its digest and a 30-minute deadline at deployment. The page clears the fragment and submits the value only when starting and completing registration with the relay. Any person with a valid link can register the first passkey. Keep terminal output private. The permanent enrollment key stays on the install computer.
- The single owner uses a discoverable WebAuthn passkey with user verification, a pinned relying party and a 15-minute Secure, HttpOnly, SameSite=Lax session. A passkey request stores nothing on the relay until it succeeds. The pending challenge waits in a signed, three-minute, HttpOnly, SameSite=Strict cookie, and each one can complete a single sign-in. Sign out on shared devices. Maintain a recoverable copy of the approved passkey with your passkey provider. There is no password reset or second-owner path.
- Manual Exchange uses HTTP Basic over TLS. Each new password is generated with a cryptographic random source, excluding lookalikes. A keyed username check filters invalid pairs at the edge. The device registry requires a separate, full HMAC-SHA256 verifier and reserves issued usernames to prevent reuse. The short username is public. Long logins from earlier versions are verified with the original format. A matching Exchange DeviceID is also required after first setup. DeviceID is supplied by the client and is not hardware attestation. Protect the password and clear any clipboard copy.
- The OAuth callback checks session-bound, one-time state and PKCE. Stored client secrets and refresh grants use AES-256-GCM with separate associated data for the configuration and each mailbox. Mailbox notifications via Pub/Sub require Google's signed OIDC identity, audience, issuer, expiration, verified email, configured project, subscription and a linked mailbox. The setup test uses the same Google identity checks with the pending project and its short-lived challenge. It only updates setup status.

## Storage and revocation

The relay stores its Google configuration, owner registration, device verifiers and the data needed for each mailbox. Keep the enrollment secret and Worker keys in a private backup. Replacing the vault key breaks access to stored grants. Replacing the device key invalidates device logins. Search timing comparisons and passkey challenges use separate keys derived from these two.

| Data | What the relay keeps |
| --- | --- |
| Setup | The pending project, challenge and verification status until the configuration is saved or a new check replaces it. A browser tab can remember the public pairing ID or the device creation time during setup. |
| Mailbox and devices | Account address, encrypted grant, Gmail IDs, message flags, folder metadata, sync progress and draft matching records. Older installations may also have an unread recovery list. |
| Sending and drafts | Request fingerprints, timestamps, outcomes and identifiers for retry handling. Receipts older than 30 days are removed in batches during later submissions and successful mailbox checks. |
| Search | Result IDs, request hashes, timing and usage counts. The relay can reuse up to 200 previews per mailbox for five minutes. Preview text, headers and thread mappings stay in memory and are lost on hibernation. |
| Diagnostics | Up to 50 recent operations per mailbox. Inbox delivery shows up to 96 events per login from the last 24 hours. The dashboard excludes message contents and search terms. |

Message bodies and attachments pass through Worker memory. The relay does not save them to its database. The client can keep local copies. Avoid request logging that could capture OAuth parameters, device credentials or email content.

**Revoke** disables one login, closes its listener and clears its sync views. The relay retains a revocation marker, reserves the issued username against reuse and can retain recent activity and receipts for that mailbox.

**Disconnect** removes the mailbox's grant, sync data and device logins. The relay keeps a disconnected marker and the registry of issued usernames. It leaves Gmail messages, local mail on the device and Google Cloud resources in place. Remove the account on the device to clear local copies. To withdraw Google's grant, use [Google account connections](https://myaccount.google.com/connections).

Never commit `.wrangler/`, deployment configuration, credential exports or Google client files. When reporting an issue, omit tokens, login details, callback URLs, message content, exported unread IDs and private logs.
