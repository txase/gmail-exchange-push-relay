# Privacy and account access

The operator controls infrastructure that can process email content and OAuth credentials. Deploy this for an account you control. Do not give strangers access to your relay or enter Google credentials into a third-party copy.

## Authentication and operations

Google grants [`gmail.modify`](https://developers.google.com/workspace/gmail/api/auth/scopes) once per connected account. Every device with a valid login for that address can read mail and attachments, manage labels, move messages to Trash, save drafts and send mail. The relay has no permanent-delete command. Gmail can automatically remove messages from Trash. Revoke devices you no longer use.

- The installer prints a private, single-use link for the first passkey. It contains a random 32-byte value in the URL fragment. The Worker receives its digest and a 30-minute deadline at deployment. The page clears the fragment and submits the value only when starting and completing registration with the relay. Any person with a valid link can register the first passkey. Keep terminal output private. The permanent enrollment key stays on the install computer.
- The single owner uses a discoverable WebAuthn passkey with user verification, a pinned relying party and a 15-minute Secure, HttpOnly, SameSite=Lax session. Sign out on shared devices. Maintain a recoverable copy of the approved passkey with your passkey provider. There is no password reset or second-owner path.
- Manual Exchange uses HTTP Basic over TLS. Each new password is generated with a cryptographic random source, excluding lookalikes. A keyed username check filters invalid pairs at the edge. The device registry requires a separate, full HMAC-SHA256 verifier and reserves issued usernames to prevent reuse. The short username is public. Long logins from earlier versions are verified with the original format. A matching Exchange DeviceID is also required after first setup. DeviceID is supplied by the client and is not hardware attestation. Protect the password and clear any clipboard copy.
- The OAuth callback checks session-bound, one-time state and PKCE. Stored client secrets and refresh grants use AES-256-GCM with separate associated data for the configuration and each mailbox. Mailbox notifications via Pub/Sub require Google's signed OIDC identity, audience, issuer, expiration, verified email, configured project, subscription and a linked mailbox. The setup test uses the same Google identity checks with the pending project and its short-lived challenge. It only updates setup status.

## Storage and revocation

The relay remembers the pending project, setup challenge and verification status until the configuration is saved or a new check replaces it. A tab can remember the public pairing ID or the device creation time while setup is in progress. The relay retains Gmail IDs, sync progress, account addresses, encrypted grants and folder metadata, search result IDs, short activity logs and any unread recovery list saved by a previous installation. Each mailbox can reuse up to 200 search previews for five minutes. Headers, snippets and conversation mappings stay in memory and disappear on hibernation. Search diagnostics store counts without search terms or message contents. Message bodies and attachments pass through Worker memory. Keep observability off for requests that may include tokens, addresses and message content.

Use **Revoke** for a lost phone login. Use **Disconnect** to remove a mailbox from the relay and review access in your Google account. To report an issue, omit access tokens, login details, message content, exported unread IDs and private logs.

Keep the enrollment secret and the Worker keys in a private backup. Replacing the vault key breaks access to stored grants. Replacing the device key invalidates phone credentials. Never commit `.wrangler/`, deployment configuration, credential exports or Google client files.
