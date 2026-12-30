# Synthetic mailbox experiments

Expand **Optional tests** at the bottom of the dashboard. Under **Mail app access**, select **Test inbox** and create a separate device login. Use this demo login for these optional tests. The test mailbox stores generated messages on your own Worker. A real Gmail account is unnecessary.

## Scroll test for Apple Mail

Use the **scroll test panel** on the iPhone. This experiment measures the timing of ActiveSync requests. It does not read Gmail or detect gestures.

1. Sign in. Select a paired **Test inbox** phone. If you still have the synthetic account, open its Inbox and refresh the dashboard. If you removed it, **Set up Test inbox** preselects the synthetic mailbox under **Apple Mail access**. Create a new app password, follow the manual setup in the dialog, open that Inbox once and refresh the dashboard. Keep your Gmail account as it is.
2. If available, check **Settings → Apps → Mail → Mail Accounts → the synthetic Exchange account → Mail Days to Sync**. Note the old value and choose **1 Week** or longer for the initial run. If the setting is missing, proceed anyway.
3. With Mail ready, tap **Start scroll test**. Open **Mail → Mailboxes → your synthetic account → Scroll Test**. If the folder does not appear, pull down in the test Inbox and reopen the mailbox list. Allow the folder list to refresh. Try reopening Mail once if needed. Keep any unread-only filter off because these messages are already read.
4. When the numbers appear, leave the list alone for 60 seconds. Keep the screen awake. Do not open messages, search, swipe or refresh during the minute. Then scroll toward the oldest item, wait 15 seconds at the bottom and scroll again. Note the highest number you see and whether it increased after the pause.
5. In the dashboard, tap **Refresh results** and then **Copy results**. Share the report with the highest number you saw and whether the minute was uninterrupted. A server reply cannot establish when Mail actually displayed a message. If the folder never appeared, the report can still help diagnose folder discovery.
6. For a separate date-range check after saving the first report, change only the synthetic account to **1 Day**. Reopen the folder and refresh its results. With the test clock anchored at creation, the expected limits are 24 items for one day, 72 for three days and 120 for a week or longer. Mail may reset the sync key or remove older messages locally. Record what actually happens and restore your original setting.
7. **End test** clears the experiment report and removes this virtual folder on the next folder sync. This leaves the synthetic Inbox, scheduled deliveries and all Gmail data in place. End and start again for a fresh run.

The server offers 120 generated, already-read items spaced an hour apart. Subjects run from **Scroll 001 of 120** (newest) to **Scroll 120 of 120** (oldest). Each response offers up to 12 additions or removals, subject to the requested window. Short initial previews allow separate body requests to be counted. The simulated server does not send push changes to encourage page requests. The timer starts when the server prepares the first page. Prefetching before you enter the folder is possible. A high number reached within a few seconds without interaction suggests automatic sync. A delay alone cannot establish that scrolling triggered an extra request.

The passkey-protected report shows counts, request types, filters, windows, continuations and relative request times. A Search attempt is logged only by name on this test login. Search is disabled in the synthetic mailbox. No query or message text is copied. The experiment stores a bounded timeline of 200 samples at most, retaining the first 12 and the most recent samples if busy. The regular synthetic activity log remains separate. A run is scoped to a single paired synthetic login and cleared on ending the test or revoking the login. Keep that login private.

### Compare refreshes in a settled test folder

This optional check records two short rounds on the selected synthetic login. Keep the existing run with **Mail Days to Sync** set to **1 Day**. Confirm the oldest item is 024. Refresh the dashboard once and sign in again if needed.

1. Tap **Record top pulls** and switch to the top of Scroll Test. Wait 10 seconds, then pull down to refresh three times, five seconds apart. Wait five more seconds before returning to the dashboard.
2. Tap **Record bottom pulls**, switch back and scroll to 024. Wait 10 seconds, then pull up past 024 three times, five seconds apart. Wait five more seconds, then return.
3. Tap **Finish comparison**, then **Copy comparison**. The short report covers only these rounds. Paste it along with any deviations from the sequence. No need to share the full request timeline. **Repeat comparison** replaces the comparison only. **End test** removes the experiment and its reports.

Times run from the button tap for each round. The idle period helps identify requests on switching apps. Each round records at most two minutes and 48 events. It uses no polling timer and does not force a hierarchy update. The shape numbers are shared across rounds. They represent a bounded selection of protocol fields, window and filter settings, body preferences, sizes, key state and reply counts. The report omits the values of keys and identifiers, credentials, message contents, and search terms. A repeated number means the recorded fields match. The server cannot see gestures, and a pair of requests alone is insufficient to justify increasing a user's chosen sync range.

### Try loading older messages in Paging Test

Use the existing **Scroll test panel** with the paired synthetic account. Finish any comparison in progress first. Keep the original Scroll Test running so the comparison stays available.

1. Set **Mail Days to Sync** to **3 Days** for the test account. Tap **Start paging test**. Only that test login gets the new folder.
2. In Apple Mail, open **Paging Test** with the Unread filter off. If needed, refresh the test Inbox and check its mailbox list again. Leave the list alone for 20 seconds after messages appear.
3. Pull down once at the top, wait five seconds, then scroll gently to the bottom without pulling past it. Note the oldest number. Expect **036**. If you already see more, record that too.
4. Pull up past the bottom once, wait five seconds and scroll to the new end. Repeat twice. Record each last number, even when one stays the same. The expected progression is **048 → 060 → 072**.
5. Tap **Refresh paging results**, then **Copy paging results**. Include the observed numbers with the report. **End paging test** removes only this folder and its report. To repeat, end it and start a fresh paging test.

This tests a timing hypothesis. The top and bottom requests in the comparison had the same ActiveSync fields. The server cannot see the gesture. Two matching requests 100–500 ms apart can unlock 12 more items. A retry or background activity can cause a false match. The three-second cooldown limits repeated additions. The first 36 items load in three pages. The five-minute observation window begins 15 seconds after the server sends item 036. At most 72 read-only items are available and narrower age filters still apply. Short bodies fit in the observed 500-byte preview. The copyable report includes at most 96 timing events, counts and the filter. Gmail history, push and read status are independent of this experiment.
