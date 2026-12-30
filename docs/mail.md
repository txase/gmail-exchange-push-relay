# Using the relay

- [Inbox paging](#gmail-inbox-paging)
- [Checking delivery](#checking-delivery)
- [Unread mail](#unread-in-gmail-and-apple-mail)
- [Two-way sync](#two-way-read-status)
- [Folders, organization and sending](#folders-and-sending)
- [Drafts](#diagnosing-an-iphone-draft)
- [Limits](#pilot-boundaries)

## Gmail Inbox paging

Paging is automatic in the standard Gmail Inbox and in the Inbox under **Folders and sending**. Other folders retain their own fixed limit. Use the existing login. No Google permission change or account reset is needed.

1. On the iPhone, set **Mail Days to Sync** to a range that contains more than 36 Inbox messages. **1 Month** is a good starting point. If your account has fewer messages in that range, try **No Limit**. Turn off the Unread filter for the test.
2. Open the Gmail-backed Exchange Inbox in Mail. Pull down once, then let the initial synchronization finish. On the **dashboard**, refresh the page and find **Inbox paging** under the Gmail address. Look for **Window 36 of 500** and **More available**.
3. Scroll toward the oldest message. Mail can request another page before you reach the end. When synchronization finishes, refresh the dashboard again. The window should move from 36 to 48 and then 60 as you continue. Stop at **End of available mail** or **Cap reached**. A short final page is normal.
4. To report a result, share the date range, the before and after window numbers and whether older messages appeared. Omit sender names, message content and credentials.

The dashboard shows the Inbox window for the folder trial if active, otherwise the most recently refreshed standard date range. It shows the number of eligible messages in the relay. Apple Mail may still be downloading them or grouping them into conversations. The extra unread option can increase the count above the window number. The maximum is 500 unique messages including extras. To start again, change the date range. Changing the range, or a new initial sync, resets the recent window to 36. A narrower range can remove cached copies from the phone. This does not change labels in Gmail.

The relay observes requests, not gestures. A pair of matching single-folder requests 100–500 ms apart with a current, fully delivered sync key can increase the window by 12. The cooldown is three seconds per login. Pairs can be missed or triggered by retries. Empty continuations, body fetches, other folders, commands and stale keys cannot grow the window. Delivery uses at most two message additions per ActiveSync response. Automatic continuations stop once the current window is delivered. A client that does not send the observed request pattern can still receive the initial window and push updates.

The relay queries Gmail for a bounded list of IDs within the phone's age filter and at most one extra ID to check for more. It obtains flags from separate scoped ID lists. New arrivals can displace the oldest item in a full window. Paging does not store message bodies, grant new write permissions, change DNS or require a timer while idle. Usage still depends on how often Mail fetches bodies, attachments and additional pages.

## Checking delivery

**Mailboxes** shows one card per Gmail address. **Mail settings** contains read status, folders, sending and older unread messages. **Activity & diagnostics** holds paging, search, delivery, event logs and **Sync now**. **Backup & disconnect** holds the unread list and account removal. During first setup, open **Mailbox settings and troubleshooting** to reach these controls.

Choose **Check push** beside a device to check that particular login. Leave the dashboard open while testing. It checks existing relay state and stops after success, dismissal or sign-out. It never sends a test email.

To share diagnostics, refresh the dashboard and expand **Activity & diagnostics → Recent activity** under the correct Gmail address. Tap **Copy recent activity**. The report includes up to 50 retained events for that mailbox, newest first, with local timestamps, action names and outcomes. The report omits account names, device identifiers, subjects and message content. If your browser blocks clipboard access, choose **Copy** on the selected text. Each new event can displace the oldest one. Copying does not trigger a mail sync.

During the folder trial, each Sync entry identifies the folder and reports additions, updates, removals and fetches separately. A response with multiple folders shows up to three, prioritizing errors and removals. **Gmail checked** means the relay checked folder membership during that request. **Cached** means it used a recent snapshot. A Google push entry summarizes the shared Inbox snapshot, which can stay unchanged when a label changes.

For new activity involving a custom label, tap **Show label names** to see current folder paths alongside the short codes. This looks up the saved hierarchy for that Gmail account after sign-in. Copied reports and the manual copy field keep the codes and omit the paths. Earlier entries marked **Other folder** cannot be identified retroactively.

Use the refresh arrow at the top of the **dashboard**. The status is a snapshot. Only the active setup or device checks refresh automatically, while the tab is visible. The test inbox, test push status and test activity are separate from Gmail.

- **Watch active** means Gmail accepted the watch. **Last Gmail push** shows the most recent verified notification that triggered a successful Inbox check since this feature was deployed. Google can send notifications when a watch starts or renews, even with no new mail.
- **Mail app** shows **Listening** while at least one connection is waiting for Inbox changes. **Not listening** can appear briefly during sync, reconnects or a network change. **Paired** only means a login has been bound to a device.
- For a background delivery test, leave Mail running in the background, lock the phone and have someone send a fresh message from a different address. Wait without opening Mail or using **Sync now**. Afterward, refresh the dashboard and check for a Google push with changes, a Ping reporting changes and a Sync returning changes. A fetch can follow automatically. Only the phone can confirm an alert appeared.
- If the Inbox is stale, pull down in the Exchange Inbox. The relay refreshes Gmail's ID list on change requests when the last check is at least 10 seconds old. **Sync now** forces a Gmail check. It cannot force iOS to display a message.
- If Mail still shows an empty Inbox while the relay lists recent messages, **Devices** → **Reload Inbox** requests one new Inbox sync for the chosen paired login. Apple Mail may discard changes stored only on the phone. The operation does not change Gmail, other logins or passwords. Skip this step when Mail is working.

### Investigate a missing iPhone alert

During the folder trial, refresh the dashboard and expand **Activity & diagnostics → Inbox delivery** under the affected Gmail account. Use **Copy delivery history** before opening either mail app. The panel shows up to 96 events from the past day, newest first, separately from the last 50 requests in Recent activity.

- **Google push** shows how many IDs were new to the bounded Inbox snapshot and how many of those were unread. An archived message or a label change can trigger a push with zero additions. Moving older mail back to the Inbox can also count as an addition.
- **Ping** records a signal for the paired phone's Inbox. A reconnect can collect a pending change. A signal alone cannot show that the phone received it.
- **Inbox** reports the number of additions and their unread flags in the ActiveSync reply. The age uses the newest Gmail receipt time on that page. Look for a recent unread addition. Older pages, retries and initial setup can also add messages.
- **Mail returned key** means a later explicit Inbox Sync used the key in that reply. The delay includes time waiting for another request. An empty continuation supplies no independent evidence. An absent confirmation is inconclusive. Only the device can show whether iOS presented an alert.

The relay records timing and counts without extra Gmail requests. The delivery report and clipboard omit addresses, content, message IDs, device IDs and sync keys. The relay keeps the pending reply key privately for matching. Expired events disappear from the report and are pruned on the next timeline write. Clearing the trial clears this history.

## Unread in Gmail and Apple Mail

Mail filters the messages it has synchronized. The starting window is the 36 most recent **messages** in the date range with the Gmail Inbox label. Gmail can group messages into conversations. The Gmail panel shows both the unread count in the relay and a separate count from Gmail's unread Inbox listing. A plus sign indicates another page of unread results. Use **Sync now** after upgrading to refresh the count, renew the watch and resend the current flags. New and existing connections default to one-way sync from Gmail. To update Gmail when you read a message in Mail, enable two-way sync for that address.

- **Include older unread** adds up to the 50 most recent unread Inbox messages within each paired device’s date range to its current window, subject to the overall 500-message cap. The relay merges duplicates. Mail may download bodies and files automatically. Older messages that become read in Gmail leave the extra set at the next sync. **Stop including older unread** returns to the regular paging window.
- **Download unread list** exports the account's saved recovery file as JSON after dashboard sign-in. It contains the Gmail address, UTC capture time, labels and Gmail API message IDs. The list includes all pages at capture time, independent of what is synced. It has no subjects, bodies or attachments. Keep the file private. It records the IDs to mark unread in the original account if recovery is ever needed. There is no automatic restore or bulk label operation.
- **Save unread list** is available when the account has no saved list. Capture is write-once. It rejects duplicates and incomplete listings beyond eight pages of 500. The list is encrypted in the mailbox with a separate encryption context. Later syncs and reloads leave it intact. **Disconnect** deletes the relay copy with the mailbox. Download it first.

## Two-way read status

1. In the **dashboard**, sign in and locate the Gmail address. Keep the existing Exchange account and app password. Use **Download unread list** if you want a separate recovery copy. Enabling two-way sync leaves an existing recovery file unchanged.
2. Follow **Google Auth Platform → Data Access** on that account. In the existing project, choose **Add or remove scopes** and add `https://www.googleapis.com/auth/gmail.modify`. Keep `gmail.readonly` for one-way connections. Select **Update**, then **Save**. Existing OAuth clients, redirects, watches and Pub/Sub configuration can be reused.
3. Select **Enable two-way sync** under the chosen Gmail account and approve the same address at Google. Gmail requires the broader modify permission for message labels. It can also compose, send and trash mail. In standard Inbox mode the only Gmail message mutation is adding or removing `UNREAD` on one message at a time. All paired devices on this account can submit read changes after they sync. Other accounts remain independent.
4. Wait for **Read status syncs both ways**. Pull down in that Exchange Inbox and let it finish before making any changes. Open a recent unread message in Apple Mail. Verify the same message is read in Gmail, then mark it unread in Mail and check Gmail again. Use a message within the 36 most recent since older unread items can leave the synced window when read. Under **Recent activity**, look for **Read status** and a successful confirmation. An automatic fetch or attachment download alone cannot write a read flag.
5. **Turn off two-way sync** immediately disables new writes for the account without deleting the mailbox or the backup. Google retains the grant. To withdraw Google's permission entirely, remove the app from [Google account connections](https://myaccount.google.com/connections) and reconnect read-only. If a testing grant expires, **Reconnect two-way** requests fresh approval.

The account and OAuth attempt are tied to the signed-in session. After approval a new sync is required and pre-upgrade keys cannot write. In standard mode the relay accepts only an explicit ActiveSync Read change for an Inbox item previously delivered to that login, checks Gmail's labels and confirms the result. An already-applied change needs no write. A newer conflicting server revision wins. Each Sync accepts at most 16 client Change commands to bound external calls. Do not use bulk mark-all in this pilot. A failed request can leave earlier individually confirmed changes applied.

### Read confirmations and duplicate alerts

After Gmail confirms a read or unread change, the relay remembers the exact revision for the login and folder that submitted it. An upload-only sync can acknowledge that revision without sending the flag back. An unrelated pending message or removal still gets its turn first. Other folders and logins receive their own updates. A later change from Gmail supersedes the confirmation immediately.

For the folder trial, **Recent activity** shows **Read status · confirmed · Inbox · no read echo** when the relay records an Inbox confirmation. A self-addressed message may still produce a **Sent** update. A Ping can also request a check when Google supplies incomplete history, when the older-unread window may change or when other folders have work. A Ping alone does not deliver another copy.

## Folders and sending

### Which folders trigger push

By default the relay signals changes in all the folders Apple Mail watches. For a phone with folder sync enabled, select **Use Inbox-only push** under **Paired phone** to limit ActiveSync Ping replies to Inbox. The status changes to **Push · Inbox only** immediately. This setting is saved independently of permissions and the number of messages kept in each folder. It stays on until you choose **Push all watched folders** or stop the folder trial.

Mail can still request Sent, labels and other folders directly. They may be out of date until Mail checks them or you open and refresh them.

### Messages delivered to yourself

When a new message arrives in both Inbox and Sent, Apple Mail can alert for each copy. After the initial Sent sync, the relay shows the new Sent copy as read while leaving Gmail and the Inbox unread. This works with either push setting and any subject. It uses Gmail's INBOX, SENT and UNREAD labels on one message ID. It requires no extra Google requests.

The relay leaves existing messages, the initial download, older mail added when the folder window grows and Sent-only unread messages alone. The display override ends when Sent observes a Gmail read or you mark the Sent copy unread. Subsequent read changes sync normally.

To check background alerts, use **Push all watched folders**, send yourself one new message and lock the phone. Expect one Apple Mail alert. **Recent activity** shows **1 shown as read** in the Sent sync entry. The log counts items delivered to Mail. Only the phone can show how many alerts appeared.

### Start the folder trial

One paired phone per Gmail account can try the wider folder set. All phones continue with the standard Inbox until selected. The owner controls the trial in the **dashboard**. The existing two-way Gmail grant already covers these features.

1. Check that there are no pending sends or unsaved local edits. Select **Folders and sending** under the correct Gmail address. Choose the paired phone, keep **12** for other folders for the first test and select **Start folder preview**. Mail may rebuild its cache and download messages or attachments again. Keep your current login.
2. Open that Exchange Inbox, pull down and check the account's folder list. Reopen Mail once if necessary. Check for Inbox, Sent, Archive, Trash, Starred, Junk, Drafts and your Gmail labels. Open a nested label, compare one message with Gmail, then try a search for an older message. **Recent activity** shows whether the phone sent a Search request.
3. Use a disposable message for an explicit move to Archive, then a separate one for a delete gesture. Check **Recent activity** after each gesture. A blocked preview is expected. Mail can briefly hide an item or report an error. Confirm the original is still in Gmail. Read and unread changes continue if two-way sync is enabled. If the recorded action is unexpected or missing, leave permissions off and share only the action and status.
4. Once the preview Inbox has synced, refresh the dashboard. Enable one feature at a time with **Apply trial settings**. Before enabling changes, clear pending attempts in Mail and confirm that the affected messages are disposable. A previously queued command could be retried by the client.
5. **Stop trial** returns the selected login to its standard Inbox and clears trial views. Allow the phone to sync again. This leaves the unread backup in place. It cannot undo Gmail changes, recall sent mail or cancel a request already accepted by Google. Avoid disconnecting or deleting the account to troubleshoot the trial.

### If Archive appears in the Inbox during preview

Compare the affected message with Gmail in a browser first. Mail can show a tentative move before the server responds. Archive includes filtered messages that skip the Inbox. They should never replace Inbox contents. Read status can still sync both ways during preview.

If the preview stays at **waiting for Mail to sync the Inbox** or shows the wrong Inbox, leave the preview on and keep moves disabled. Make sure there are no unsent messages or pending local edits. A rebuild can discard changes that exist only on the phone.

1. In **Devices**, choose **Reload Inbox** once for the affected Gmail login. This updates an older preview to use the original Inbox identifier. The request keeps the other folder views, permissions and saved unread list intact. It makes no changes to Gmail.
2. Open this Exchange account's **Inbox** and pull down once. Let it finish. Compare recent subjects with Gmail without opening unread messages. Check Archive separately, then return to Inbox.
3. Refresh the dashboard. **Folders and sending** should show an Inbox message count. Once Mail is idle, check **Mail app** for **Listening**. If the Inbox is still wrong, copy fresh **Recent activity** before attempting any mail actions. The new log distinguishes Inbox, Archive, other folders and requests to refresh the folder list.

### When a removed label still shows a message

Check the message in Gmail, then open that label in the Exchange account and pull down once. Let the folder finish loading all pages. A message in Inbox stays there when you remove a custom label in Gmail. Avoid using the trash button to clear a stale copy.

On the first sync of a previously used label after the update, the relay checks Gmail and can repeat removals for that label's retained item IDs. An activity count may include those corrections. The repair only updates the phone's label view. It leaves Gmail, the Inbox and other labels intact. If a stale item persists, refresh **Recent activity**, use **Show label names** to identify the folder and copy the recent entries with its code.

### Organization

**Allow moves, archive, Trash and stars** permits the following actions on previously delivered individual messages. Mail transmits a protocol command for each gesture. Verify the command in preview first.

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

MoveItems to a destination and Delete in a folder are distinct requests. A message can appear in multiple folders. Nested labels can have empty parent folders that exist only to display the hierarchy. The trial supports up to 200 label folders including parents and 32 folders per Ping. Manage label names and the hierarchy in Gmail. Use small batches. A failure after earlier changes cannot roll them back.

### Outgoing mail

1. Check Apple Mail’s Outbox for pending messages before enabling sending. Under **Folders and sending**, set **Outgoing mail** to **Only to myself** and choose **Apply trial settings**. Keep draft saves and other permissions as desired.
2. Open the relay Inbox in Mail, refresh it, then compose a new, short message. Choose the relay account as the sender. Address it only to the connected primary Gmail address, without aliases, Cc or Bcc.
3. Send once. Verify a single copy in Gmail Sent. Refresh the dashboard and look for **Sending · Only to myself** and **Gmail accepted the submission**. A repeated request for the same submission may show **Already accepted by Gmail · retry acknowledged**. Acceptance does not verify delivery to a recipient.
4. **Any recipient** becomes available after Gmail accepts a self-send. The selection stays on **Only to myself** until the owner changes it. Check the Outbox again before widening access.

**Self-send confirmed** means Gmail accepted a self-send during this phone's trial. **Latest request** describes one ActiveSync command. A later blocked request leaves that confirmation intact. The relay reports whether a blocked request reused an already accepted request ID. Different IDs alone cannot establish how many times the user tapped Send.

The Sending line retains the latest request time, command, ActiveSync version and outcome, plus the most recent Gmail acceptance time for the current sending mode when available. It is included in **Copy recent activity**. The summary omits recipients, subject, message text and provider error bodies. If the submission is unconfirmed, check Gmail Sent before trying again. A retry with a different request ID could cause a duplicate.

Mail may cache capabilities. If Send is unavailable, reopen Mail, then report the activity entries. Test reply, reply all and forward using controlled accounts. The client supplies recipients. For SmartReply the relay requests Gmail threading and can append a quoted snippet. SmartForward can attach a sanitized-header .eml when the client has not supplied a complete replacement MIME message. Complete outgoing MIME, including encoding and attachments, must fit in 6 MiB.

The relay records a hashed device and client ID reservation before submission. A repeat with that ID and the same accepted content returns success. Rejected or uncertain IDs cannot submit again while retained. Receipts are eligible for cleanup after 30 days.

### Diagnosing an iPhone draft

Copy the contents of any unconfirmed draft outside Mail first. Leave the Exchange account in place and avoid resetting its cache. To test with **Allow draft saves** enabled, keep **Outgoing mail** disabled and create one disposable draft from the relay account. Give it a unique subject and a short body, with no recipients or attachments. Save it once. Check Drafts in Gmail on the web before refreshing Mail.

Reload the dashboard page and read **Draft sync** under **Folders and sending**. The same line appears in copied activity when draft saves are on. It covers requests observed since the diagnostic release or the most recent activation of draft saves. It cannot reconstruct earlier saves.

- **ActiveSync** shows the version Mail requested on its last Sync or FolderSync. The offered versions on an authenticated OPTIONS check can differ from the version Mail uses. The relay also advertises current capabilities on folder-list responses for this trial. It never requests a forced account reset.
- **Drafts requested** means Mail asked to sync the Drafts folder. A folder refresh on its own does not upload a draft. **No save request seen** means the relay has not decoded an Add or Change for that folder during this observation period.
- **Add** and **Change** show the latest operation observed, its time, version, body format and outcome. **Gmail confirmed** means the relay obtained Gmail draft and message IDs. Check the specific draft in Gmail, especially after several saves. Older **Check Gmail** entries cannot distinguish local failures from Gmail errors.
- For a **MIME** draft, the relay reads the top-level message headers before contacting Gmail. The older **Invalid draft MIME or sender** entry means this local check failed. It cannot distinguish an address mismatch from a formatting problem. New entries specify the reason. If **From** or **Sender** does not match, check the address selected in the compose window against the connected Gmail address. Leave the Exchange login and outgoing permissions alone.
- On a confirmed save, **LF headers** means the relay converted the header line endings to CRLF. **empty From** means the relay used the connected Gmail address. **matching Sender** means it removed a redundant sender field after checking the address. **UTF-8 BOM** and **base64 wrapper** identify a leading encoding marker or one canonical base64 envelope around a MIME message. These adjustments apply only to drafts. The relay leaves the enclosed MIME body and attachment bytes intact.
- A missing body, truncated data, separate attachment operations, an incomplete edit, or a send request blocks the draft write. An empty attachment list is accepted. A stale draft or sync key mismatch needs reconciliation before editing.
- **Draft ID reused with different content** refers to the phone’s ActiveSync request ID. The relay rejected that submission before writing to Gmail. Check earlier activity for any separate confirmation. Keep the local copy and back up the text. Changing the subject alone does not change the request ID.
- **Client ID reused on later sync** means Mail reused a request ID after a confirmed save. The relay accepted a different draft on an established, current Drafts sync key. A repeat of the original content can still return its earlier receipt. Changed content on the same key, an unacknowledged page or a stale key cannot replace that receipt. A save updates an existing draft only for a valid Change or a [matched body edit](#matching-body-edits-on-the-paired-iphone).
- **Gmail rejected save** includes the HTTP status. A rate limit response or a temporary problem before the write can allow Mail to retry. **Save unconfirmed** means the write might already have succeeded. Check Gmail before creating another copy. The relay blocks repeated writes with the same outstanding request ID.

The diagnostic retains timestamps, fixed labels and numeric statuses. It never saves the draft text, subject, addresses or a provider error body. Disabling draft saves clears the status, while normal activity and duplicate protection have separate retention. A confirmed draft missing from an immediate Gmail listing has a 60-second grace period from the start of its save. An external revision of the same draft still takes precedence. For matched edits, the relay also ignores listings of the exact superseded revisions within that grace period.

### When an edit creates a second draft

Check **Draft sync** on the refreshed dashboard. A **Change** targets an existing server item. The relay checks its Gmail draft revision before replacing the content. Some clients submit an **Add** and later a separate **Delete**. An Add that matches the last version of a tracked draft updates it. Otherwise a separate copy may appear. The relay acknowledges removal of an obsolete Mail ID locally. It refuses to discard the Gmail copy because [Gmail's draft deletion API](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/delete) would permanently remove it. Neither subject nor time determines which draft to update.

To isolate an iPhone edit, keep outgoing mail disabled. Save one new disposable message with no recipients or attachments. Leave Gmail closed during both saves. Instead, refresh the dashboard and wait for **Gmail confirmed** on the first save. Reopen that same draft in the relay account’s Drafts folder in Mail. Change only its body and use **X → Save Draft**. After about 10 seconds, refresh the dashboard and copy **Draft sync**. Then count the copies in Gmail’s Drafts list without opening them. Avoid other draft saves during the test and do both saves within 30 minutes.

- **Upload only** means Mail asked to upload without downloading pending changes. A confirmed Add already gives Mail a server ID. The relay remembers that ID when later paging through other items.
- **Message-ID** and **Apple UUID** indicate whether the MIME Message-ID and X-Universally-Unique-Identifier were present and comparable with the preceding confirmed save within 30 minutes. **Same** and **different** describe one header at a time. For matched edits the comparison uses the earlier save of that particular draft. These diagnostics omit the subject and body.
- **Delete blocked** describes what Mail asked to discard. **Previous save** and **latest save** compare the delivered target with the preceding and latest confirmed saves. A replay does not advance the pair.
- Gmail gives a [draft a stable ID](https://developers.google.com/workspace/gmail/api/guides/drafts) and replaces its message on a save. **Different Gmail revision** means the same Gmail draft had a different underlying message in the relay’s folder view at deletion time. The relay issues a new Mail ID for an externally replaced revision so an old edit cannot overwrite it. **Same Gmail revision · new Mail ID** means only the Mail ID changed.
- **Other Gmail draft** means the target has a different Gmail draft ID from both recent saves. **Unknown item**, **Mail ID only**, or a missing comparison are inconclusive. The earlier **other draft** result compared only Mail IDs and cannot be reclassified retroactively.

The dashboard and activity report expose only comparison results. A separate per-mailbox record holds digests of the latest client identifiers and the two recent sets of Mail, Gmail draft and Gmail revision IDs. The record rolls forward on each confirmed save, ignores each save after 30 minutes and clears when draft saves are disabled or the trial ends. The comparison alone makes no extra Gmail requests and never authorizes a write.

### Matching body edits on the paired iPhone

**Allow draft saves** automatically includes matching, in every outgoing mail mode. The first eligible save shows **Tracking new draft** in **Draft sync**. Look for **Matched body edit** on later saves. Changing outgoing mail permissions keeps current matches. Disabling draft saves or ending the trial clears them.

A matched edit replaces the earlier text in Gmail. Avoid editing the same draft in two places at once. A simultaneous web save between the revision check and the update could be lost.

The first eligible upload creates a new Gmail draft. Matching never adopts existing Gmail drafts or consolidates older copies. An edit submitted as a new Add after a settings reset can create a separate draft. The relay tracks at most 24 drafts for 24 hours from each initial save, with up to 12 replacements apiece. Expired entries are pruned on the next new upload. The paired Drafts view holds local item IDs, timing and digests of identifiers, subject and recipient fields. No text or addresses are stored in the matching record.

Matching requires a single upload-only ActiveSync 16.0 MIME Add, current sync key, a nonempty subject, unchanged subject and recipient fields, the same device and Apple UUID, and a fresh Message-ID. It accepts nonempty plain text, HTML or a simple plain/HTML pair up to 32 KiB, excluding replies and attachments. The exact earlier version must have reached the phone. Gmail must still report the same revision immediately before the update. Another update requires Mail to retire the prior local ID. A discard request for the current draft ends matching for it and leaves the Gmail copy intact. A mismatch may create a separate copy or block the save. Check Gmail before trying again.

### Drafts, search and history

- Gmail Drafts is visible in preview. **Allow draft saves** also offers ActiveSync 16.0. Apple Mail may keep using 14.1 or local drafts. Test with a brand-new disposable draft. New plain text, HTML and complete MIME drafts can be saved. Replacing an existing draft requires a complete MIME body and a matching current Gmail draft message ID. Partial edits, permanent discard and sending by draft update are unsupported. Verify the draft in Gmail before relying on it.
- Choose 12, 50 or 100 recent messages per folder outside the Inbox. The Inbox uses automatic paging with an optional older unread window. Apple Mail’s Find command supports text phrases and dates in one folder or the mailbox, with a maximum of 150 results. For uncached results, the first page holds up to 12 messages and later pages hold up to 24. Fully cached and validated pages can hold up to 48. Only six lists of result IDs are kept. References expire after five minutes. Repeat the search if needed. Search results outside the synced window are for viewing.
- Starting the trial broadens the Gmail watch to include non-Inbox changes. Signed notifications use Gmail history to identify which folders to refresh. Incomplete history can trigger a broader refresh. Stopping the trial requests the standard watch again. Opening folders adds Gmail list calls and storage activity. Start small and monitor Cloudflare usage before expanding.

#### Checking search beyond the sync window

Choose an older message that still has Gmail’s Inbox label. In the relay Inbox in Apple Mail, choose **Current Mailbox**, type a distinctive word from its subject and submit with the keyboard. After a few seconds, refresh **Recent activity**.

- **Find · Inbox** shows how many results the relay returned on this page and the total available within the 150-result limit. The entry also counts results older than 30 days on that page. **Capped** means Gmail has more matches. Narrow the search with another word or a date filter, such as `invoice before:2025-01-01`. Open one result to check that Mail can retrieve it. **Find · Mailbox** means the phone omitted the folder ID. Gmail excludes Spam and Trash from this search.
- **Search · Mailbox** indicates the older ActiveSync search command. A store status means the relay rejected the search.
- **Sync** and **Ping** alone show routine checks. **ResolveRecipients** and **Directory** concern address lookups. When reporting a problem, share the time and relevant activity lines. Leave out the search terms and message contents.

The paired folder trial accepts the newer Find command used by Apple Mail without negotiating full ActiveSync 16.1 support. It searches Gmail independently of the phone’s sync window. Try words, quoted phrases or simple filters such as `subject:invoice` and `from:person@example.org`. The relay also accepts `before:YYYY-MM-DD` and `after:YYYY-MM-DD` when Mail passes them through. Gmail interprets dates at midnight Pacific time and matches words differently from Exchange. A trailing wildcard is treated as a word search. Complex expressions, directory lookups and recursive searches under a parent label are unsupported.

Find uses the existing Gmail grant. Gmail selects the matches and their order. The relay checks for attachments alongside the history check or preview reads. It runs up to five Gmail requests at once, including thread reads and single-message reads. When previews are missing, the first response is limited to 12 results so Mail can get started quickly. Later responses carry up to 24 results, reducing a full 150-result search from 13 pages to seven. A page can grow to 48 results only when all its previews are cached and pass a Gmail history check. Smaller ranges requested by Mail take precedence. If Mail has already synced a message in that folder, the relay reuses its existing ID. Older results retain stable, read-only IDs while a matching result list remains valid. The relay keeps six lists for five minutes each. Repeat a search if a result expires.

Mail can download results automatically. Requests for specific properties return just those properties. A headers-only request can use a history-checked preview. For a simple MIME message, the relay can serve the original bytes from one Gmail read. When attachment references or ambiguous headers require Gmail’s parsed message, it also fetches that structure.

### Why Find uses direct Gmail reads

In eight paired tests on Cloudflare, the relay read the same metadata using five concurrent direct requests and a [Gmail batch](https://developers.google.com/workspace/gmail/api/guides/batch). Each test covered 16, 17, 19 or 21 requests, including one or two threads. Each size ran in both orders. All eight pairs matched. The second method was faster in every pair, so the first position is the more useful comparison for uncached searches.

| Mean metadata time per page | Direct | Batch |
| --- | ---: | ---: |
| First in the pair | 843 ms | 794 ms |
| Second in the pair | 440 ms | 293 ms |

The first-position difference was about 50 ms per eligible page. At four such pages that would save about 0.2 seconds. These are server measurements on one mailbox, excluding phone latency. Each inner request still consumes Gmail quota. The small observed gain did not justify a separate multipart parser, per-part error handling and retry policy.

### Search timing on an iPhone and in a replay

On one iPhone, a broad Inbox search took about 10 seconds before the change and 6–7 seconds afterward. These were estimates from watching Mail display results. The timing can vary with Gmail latency, the mix of conversations and how much mail the phone already has.

A separate local replay started with an empty preview cache and 150 synthetic matches. It requested successive 101-item ranges, simulated a 150 ms delay per Gmail call and compared each encoded ActiveSync result. All 150 results were byte-for-byte identical and arrived in the same order.

| Replay measurement | 12 per page, four concurrent reads | 12 then 24 per page, five concurrent reads |
| --- | ---: | ---: |
| Pages with results | 13 | 7 |
| Time to first page | 1.08 s | 0.76 s |
| Time through last page | 6.87 s | 4.73 s |
| Estimated Gmail units for Find | 2,378 | 2,375 |

The replay measured the combined effect of larger continuation pages, concurrent attachment checks and shared scheduling of thread and message reads. It excluded phone network time and later message downloads.

### Checking search quota

Refresh the dashboard and look for **Search quota** below **Inbox paging**. **Copy search report** copies the quota summary and timing history after a supported Find request. **Copy recent activity** also includes them after the 50 activity entries rotate. It omits queries, addresses, message IDs and content. The main count includes attempted reads for Find and related fetches, even if a request fails. A regular fetch of a previously synced result during the five-minute window can also be attributed to that search. The relay cannot tell which downloads Mail started automatically.

- **Search timing** shows the last six first-page requests from the past 24 hours, oldest first. A repeated first page gets its own row. A row represents a request from Mail, which can run searches automatically. It cannot tell when you tapped Search.
- **Received** is when the Worker first saw the request. **Entered queue** and **Started** bracket the wait behind other mailbox work. **First page** measures processing after that wait. **Last Find reply** covers result pages and errors, excluding follow-up downloads and empty probes beyond the last result. Timestamps use the browser's local time.
- Each row compares the normalized terms, folder and search ID with the preceding row. The mailbox stores keyed comparison values to survive hibernation. Only the comparisons appear in the report. The next timing write drops expired entries and resetting the folder views clears them.
- **Units already in use** estimates the rolling search budget consumed before the first page, including related downloads. **For Find** counts the Gmail requests for that row's result pages, in quota units. A repeated search can reuse a result list and still request fresh previews.
- **Results** counts returned rows, including repeated pages. **Fetches** counts follow-up requests for those results. **Gmail reads** separates metadata, parsed messages and original MIME reads. A recorded HTTP error contains only its status and a recognized quota reason if available.
- The estimated budget for searches and related fetches is 4,800 Gmail units per mailbox in a rolling minute. The relay rounds each five-second interval up for safety. This leaves room for ordinary sync and push under [Google’s standard limit](https://developers.google.com/workspace/gmail/api/guides/quotas) of 6,000 units per user per project per minute. Other activity can still use that allowance. Deferred requests receive HTTP 503 and a retry time. Repeated Gmail quota errors extend the cooldown. If an older message is unavailable, wait until the indicated time and open it again.
- Individual **Find** lines estimate only completed result pages. Each line includes all previous pages for that search. Use the last figure to avoid double counting.
- **Without reuse or grouping** estimates the same pages with individual metadata reads. With 100 hits this usually comes to 2,010 units. Unrelated messages on a cold cache may see little or no savings.
- **Cached** counts previews reused from sync, a prior search or an earlier conversation read. Each mailbox holds up to 200 previews in memory for up to five minutes of reuse. Hibernation discards them. The relay samples Gmail's current history ID before filling an empty search cache, even if a previous push supplied an older ID. It checks history again before reusing previews and invalidates changed messages. Incomplete or expired history clears the cache.
- **Thread reads** counts requests for conversation metadata when the requested range includes at least three uncached matches from one conversation. Only matching message IDs qualify. Incomplete results or responses over 256 KiB can require individual reads, shown as **fallbacks**. Gmail sometimes omits preview text.

## Pilot boundaries

- Up to eight Gmail accounts and 24 device logins in total. Each account has a separate SQLite-backed Durable Object. The owner registry maps a generated login to exactly one account. Separate app passwords are required even when adding the same phone to several accounts.
- Rolling Inbox window of 36 to 500 messages, including optional older unread items, with at most two new bodies per sync reply. An item leaving the window disappears from the phone's relay Inbox. The standard Inbox omits the optional trial features above. A Gmail read-state change updates the message revision. For previously delivered messages, the relay sends the new read flag without fetching MIME.
- Mail may automatically request the entire MIME message. The pilot allows up to 6 MiB per raw MIME message or attachment, with a shared response budget. Base64 and headers make MIME bigger than the file. The entire file must fit before serving a byte range. The structured message response is capped at 2 MiB before falling back to metadata. Some HTML-only messages show a snippet if MIME is unavailable. Test large or complex mail in Gmail. Synthetic tests of larger files do not establish production Gmail performance.
- The Gmail adapter checks the shared Inbox and unread lists on each authenticated notification or regular check. A phone with a date range also refreshes its own Inbox and unread lists when invalidated, when paging or on a Sync outside the 10-second coalescing interval. The folder trial adds a starred list. The two requests are independent and a concurrent mailbox change can take another sync to appear. It checks Google for message contents during Sync or ItemOperations. Delivery bursts beyond the window can be missed. Stored state includes Gmail IDs, revision records, mailbox addresses, encrypted grants and folder names, search result IDs, submission receipts, the unread backup and operational state. Each mailbox retains up to 50 activity entries. The Gmail panel displays the retained entries with times, protocol actions and outcomes. Retrieved bodies and file contents are not written to storage. The demo separately retains up to 24 synthetic messages and 50 activity entries.
- The Worker holds the phone's long HTTP request. A hibernatable WebSocket lets the mailbox sleep while waiting. The Watch, push callback, network calls and decoding consume resources while running. Measure Cloudflare CPU, request counts, Durable Object duration, and storage writes with representative real mail. There is no guarantee this workload remains under free quotas.
- Google verification and privacy requirements need separate review before wider release. This is a personal pilot.
