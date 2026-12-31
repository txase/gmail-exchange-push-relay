# Using the relay

Connect Gmail once, then use **Devices → Add device** for each mail app and address. Use a new username and app password on each device, even for the same address. The first sign-in binds the login to the client’s ActiveSync device ID.

Each device syncs and listens for changes independently. A single Gmail watch supplies updates to all of them. Each device can alert you about the same message. Reading or moving a message changes it in Gmail and syncs to the other devices. Search quota is shared within the mailbox.

## Checking delivery

Mail syncs automatically. **Refresh** only updates the status on the dashboard. You can close the dashboard and still receive mail.

- **Gmail push** shows whether Google accepted the watch. The last push may have been a read, label or draft change.
- **Devices** counts Inbox listeners, including pending logins in the total until they expire. Find each device’s last sync and current state in the device list. An idle device can be offline or between requests. If alerts stop, expand **View troubleshooting steps** or select **Check push** beside the idle device.
- **Activity** lets you filter both reports by device when two or more logins have signed in. Recent activity includes shared Gmail events in each view.
- **Activity → Inbox delivery** traces the last day of Inbox events, up to 96 entries for the selected device or 96 across all devices. A Ping asks Mail to sync. An unread Add means the relay sent a message. A returned sync key indicates the client used the response. Check each device to confirm that it displayed an alert.
- **Activity → Recent activity** shows up to 50 recent operations and failures. The copy buttons omit account addresses, device names, message content and Google identifiers. Review reports before sharing them.
- **Manage account** lets you disconnect the mailbox and remove its device logins.

### When something needs attention

- **Gmail check failed** — The relay schedules another check in 15 minutes. **Retry now** checks Gmail sooner, requests a fresh push registration if configured and asks listening devices to check for changes. It leaves your mail and device logins intact.
- **Push unavailable** — The relay checks for mail every 15 minutes and retries push registration after an hour. You can wait or choose **Retry now**. If an existing registration is still active, the relay retries renewal automatically.
- **Google access needs renewal** — Select **Reconnect Gmail** and sign in with the same account. Keep your existing device passwords.
- **Quota pause** — Wait until the time shown. A search pause applies to search alone. The relay retries failed mailbox checks automatically.

If a message appears without an alert, check **Settings → Apps → Mail → Notifications → Customize Notifications** on iPhone. Enable **Alerts** for this Exchange account. Check Focus and Apple Watch delivery too. An unread self-send can have both Inbox and Sent labels. The relay shows the newly arrived Sent copy as read to avoid duplicate alerts. This leaves Gmail and the Inbox unread.

## Reading and searching

The Inbox initially syncs up to 36 messages within the client’s date range. On Apple Mail, scrolling can increase the window by 12 at a time, up to 500. The relay recognizes a pair of closely spaced requests from the phone. Other clients may never send this pattern. Changing **Mail Days to Sync** resets the window. Items that leave this window remain in Gmail. Other folders normally show 12 recent messages each.

Search in the relay Inbox or a label to include older Gmail messages. Apple Mail’s Find can return up to 150 matches. If the search hits that cap, narrow the terms or add a date such as `invoice before:2025-01-01`. Results outside the synced window are for viewing. Search references expire after five minutes. Repeat the search to renew them. If the dashboard shows a quota pause, wait until the indicated time before retrying.

Incoming attachments and raw MIME messages are limited to 6 MiB each, subject to a shared response budget. A whole attachment must fit even for a byte range. Base64 and headers increase MIME size. Mail can request bodies and files automatically. Use Gmail for large files or messages that show only a preview.

## Organization

Opening a message or marking it unread in a mail app updates Gmail when the app submits the change. Fetching a body or attachment alone leaves the read flag unchanged. Other devices receive confirmed changes independently.

| Mail request | Gmail result |
| --- | --- |
| Inbox → Archive | Removes INBOX, keeping other labels. Archive is a filtered view excluding Inbox, Sent, Drafts, Spam and Trash. |
| Inbox → custom label | Adds that label and removes INBOX. |
| One custom label → another | Adds the destination and removes the source. Other labels stay in place. |
| Explicit move to Trash from an eligible folder | Moves the entire message to Gmail Trash. This affects all views of that message. |
| Trash → Inbox | Restores the message and adds INBOX if needed. |
| Flag or clear flag | Adds or removes STARRED. |
| Sync Delete in a custom label or Starred | Removes only that label or star. |
| Sync Delete in Inbox, Sent, Archive or Junk | Requires an explicit DeletesAsMoves request for Trash. An ambiguous request is blocked. |
| Delete in Trash or Drafts, empty folder or permanent delete | Blocked. Gmail's own retention and automatic cleanup still apply. |

MoveItems to a destination and Delete in a folder are distinct requests. A message can appear in multiple folders. Nested labels can have empty parent folders that exist only to display the hierarchy. The relay supports up to 200 label folders including parents and 32 folders per Ping. Manage label names and the hierarchy in Gmail. Use small batches. A failure after earlier changes cannot roll them back.

## Sending and drafts

Use the connected Gmail address as the sender. No separate activation is needed. The relay accepts new messages, replies and forwards including Cc and Bcc. A complete outgoing MIME message must fit in 6 MiB. If submission is uncertain, check Gmail Sent before composing a replacement. Retrying the same client ID cannot confirm a send for which Gmail did not return a receipt.

Mail can save drafts using ActiveSync 16.0. Compatible body edits update the same Gmail draft. A changed recipient, attachment, conflicting Gmail revision or ambiguous identifier can cause a separate draft. The relay keeps the existing draft in these cases. Delete unwanted drafts in Gmail. Keep a copy of important work until you see it in Gmail.

## Device access

**Revoke** removes one login. **Disconnect** removes an address, all its logins and the relay’s stored state for that mailbox. To withdraw the Google grant, also visit [Google account connections](https://myaccount.google.com/connections). See [privacy and account access](privacy.md).
