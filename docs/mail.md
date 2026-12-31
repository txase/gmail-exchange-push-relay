# Using the relay

Connect Gmail once, then use **Devices → Add device** for each mail app and address. Use a new username and app password on each device, even for the same address. The first sign-in binds the login to the client’s ActiveSync device ID.

Each device syncs and listens for changes independently. A single Gmail watch supplies updates to all of them. Each device can alert you about the same message. Reading or moving a message changes it in Gmail and syncs to the other devices. Search quota is shared within the mailbox. A relay supports 24 device logins in total and 12 simultaneous push listeners per mailbox. Revoke expired and unused logins to free slots.

## Checking delivery

Mail syncs even when the dashboard is closed. Tap the refresh icon by **Updated** to reload the status. This leaves the automatic Gmail checks on their usual schedule.

- **Mailboxes** shows whether Gmail push is active. The last push may have been a read, label or draft change. When the dashboard shows a listener count, the total includes pending logins until they expire.
- **Devices** shows which clients are listening. Expand a device to see its options. **Idle** is normal between requests or while offline. If offered, use **Check setup** before the first Inbox sync or **Check push** afterward to see which step is pending.

Expand a mailbox to see its reports. With multiple devices, you can filter either report by device. Shared Gmail events appear in each device’s recent activity.

- **Recent activity** shows up to 50 recent operations and failures.
- **Inbox delivery** traces the last 24 hours of Inbox events, up to 96 entries for the selected device or 96 across all devices. A Ping response reporting a change prompts Mail to sync. An unread Add means the relay returned an unread message to Mail. A returned sync key indicates the client used the response. Only the device can confirm whether it displayed an alert.
- **Copy** omits account addresses, device names, message content and Google identifiers. Review reports before sharing them.
- **Manage account** shows the Google project, last Gmail check, push registration and estimated Gmail quota used by the latest search. Disconnecting the mailbox removes its device logins.

### When something needs attention

- **Check failed** — The dashboard shows the next scheduled check. When available, **Retry now** checks Gmail sooner, requests a fresh push registration if configured and asks listening devices to check for changes. It leaves your mail and device logins intact.
- **Push unavailable** — The relay checks for mail every 15 minutes and retries push registration after an hour. Choose **Retry now** if offered. While Google is limiting requests, wait for the scheduled retry.
- **Reconnect required** — Select **Reconnect Gmail** and sign in with the same account. Keep your existing device passwords.
- **Rate limited** — The relay retries failed mailbox checks automatically. If you see a separate search pause, wait until the time shown before searching again.
- **Checks every 15 min** — The relay is configured for polling. New mail can take up to the next successful check to arrive.
- **Push active** with a renewal warning — The current registration still works. The relay retries renewal automatically.
- **Status unavailable** — Refresh the dashboard to try loading the mailbox status again.

If a message appears without an alert, check **Settings → Apps → Mail → Notifications → Customize Notifications** on iPhone. Enable **Alerts** for this Exchange account. Check Focus and Apple Watch delivery too. An unread self-send can have both Inbox and Sent labels. The relay shows the newly arrived Sent copy as read to avoid duplicate alerts. This leaves Gmail and the Inbox unread.

## Reading and searching

The Inbox starts with up to 36 recent messages within the client’s date range. Older installations with unread backfill enabled can also include earlier unread messages in that range. On Apple Mail, scrolling can increase the window by 12 at a time, up to 500. The relay recognizes a pair of closely spaced requests from the phone. Other clients may never send this pattern. Changing **Mail Days to Sync** resets the window. Items that leave this window remain in Gmail. Other folders normally show 12 recent messages each. Mail can fetch previews or full messages before you open them.

Search in the relay Inbox or a label to include older Gmail messages. Apple Mail’s `Find` can return up to 150 matches. The older `Search` command returns up to 100. For more specific results, try `subject:invoice` or `invoice before:2025-01-01`. The relay supports a subset of Gmail search syntax. The client decides which terms and folder scope reach the server. Results outside the synced window are for viewing. Search references expire after five minutes. Repeat the search to renew them. If the dashboard shows a quota pause, wait until the indicated time before retrying.

## Attachments

**Sending and drafts.** [Personal Gmail](https://support.google.com/mail/answer/6584?hl=en) allows 25 MB of attachments in total. The [Gmail API](https://developers.google.com/workspace/gmail/api/guides/uploads) accepts a complete MIME message up to 35 MiB. Headers, quoted mail and Base64 encoding count toward that limit. Forwarding an email as an attachment encodes it again. For larger files, share a Drive link yourself. The relay never uploads files to Drive.

**Receiving.** The relay allows 50 MiB per response across full MIME messages and files, with up to four large streams at a time. Gmail serves a whole attachment even when Mail requests a range, so the entire file counts. A complete encoded email can exceed the limit even when its files fit separately. Mail can also request a shorter preview. If a download fails, open the original in Gmail.

Your mail app and Google Workspace administrator may set different limits.

## Organization

Opening a message or marking it unread in a mail app updates Gmail when the app submits the change. Fetching a body or attachment alone leaves the read flag unchanged. The relay avoids echoing a confirmed read change to the same device and folder. Other devices receive confirmed changes independently.

| Mail request | Gmail result |
| --- | --- |
| Inbox → Archive | Removes INBOX, keeping other labels. Blocked if the message also has SENT. |
| Inbox → custom label | Adds that label and removes INBOX. |
| Custom label → Inbox | Adds INBOX and removes that label. |
| Move to Starred from an eligible folder | Adds STARRED and keeps the other labels. |
| One custom label → another | Adds the destination and removes the source. Other labels stay in place. |
| Explicit move to Trash from an eligible folder | Moves the entire message to Gmail Trash. This affects all views of that message. |
| Trash → Inbox | Restores the message and adds INBOX if needed. |
| Flag or clear flag | Adds or removes STARRED. |
| Sync Delete in a custom label or Starred | Removes only that label or star. |
| Sync Delete in Inbox, Sent, Archive or Junk | Requires an explicit DeletesAsMoves request for Trash. An ambiguous request is blocked. |
| Delete in Trash or Drafts, empty folder or permanent delete | Blocked. Gmail's own retention and automatic cleanup still apply. |

Archive shows mail outside Inbox, Sent, Drafts, Spam and Trash. Messages that skip the Inbox because of Gmail filters can appear here. A recently archived message can fall outside the 12-message window.

An explicit move and a folder Delete are distinct requests. The relay blocks moves into Sent or Drafts. From Trash, only a move to Inbox is supported. A message can appear in multiple folders. Nested labels can have empty parent folders that exist only to display the hierarchy. The relay supports up to 200 label folders including parents and 32 folders per Ping. Manage label names and the hierarchy in Gmail. Use small batches. A failure after earlier changes cannot roll them back.

## Sending and drafts

Use the connected Gmail address as the sender. No separate activation is needed. The relay accepts new messages, replies and forwards including Cc and Bcc. If a send times out, check Gmail Sent and the device Outbox before retrying. The relay remembers recent client requests to prevent duplicate submissions. It cannot always tell whether Gmail accepted a request after a connection failure.

Draft saves require ActiveSync 16.0. New drafts can contain plain text, HTML or a complete MIME message. Updates require complete MIME. Include attachments in the message itself. The relay rejects separate draft attachment operations.

For compatible body edits from the same iPhone, the relay updates the existing Gmail draft. It tracks up to 24 drafts per login for 24 hours, with up to 12 matched edits per draft. A changed subject or recipient, an attachment, a conflicting Gmail revision or an uncertain match can result in a separate copy or a rejected edit. Delete unwanted drafts in Gmail. Keep a copy of important work until you see it in Gmail.

## Device access

**Revoke** removes one login. **Disconnect** removes an address, all its logins and the relay’s sync data for that mailbox. To withdraw the Google grant, also visit [Google account connections](https://myaccount.google.com/connections). See [privacy and account access](privacy.md).
