# Connect Gmail and Apple Mail

[Deploy the relay and enroll your passkey](deployment.md) first. Replace `relay.example.com` throughout with the hostname in your own dashboard. Start with a test mailbox.

## Connect Google

Use a Google account permitted to create projects. The Google setup is easiest on a desktop. The relay does not need an administrator login to Google Cloud.

1. Sign in to **Google setup in Mail Relay**. For a project created by a previous attempt, type its project ID and choose **Resume setup**. For a first installation only, use **New project** and keep the generated ID. Review the selected project and script, select **Copy for Cloud Shell**, then paste the whole block into [Cloud Shell](https://shell.cloud.google.com/) with the intended Google account. The dashboard fills in the hostname in `scripts/google-cloud.sh`. Use the generated block so the callback and subscription point to your instance. No default project is changed.
2. The script enables Gmail, IAM and Pub/Sub. It creates a topic called `gmail-relay` and gives Gmail's push identity publisher access to this topic. It creates a dedicated push service account and lets the project's Pub/Sub service agent mint tokens for that identity. The subscription is `gmail-relay-push`. Its endpoint and OIDC audience must both be `https://relay.example.com/push/gmail`. The script does not link billing. If Google requires billing for Pub/Sub, leave authenticated push unchecked. Once Gmail API access is available, this mode checks every 15 minutes. Cloudflare Free and Google Cloud terms are separate.
3. Follow the printed Google Auth Platform link for the new project. Configure the app name and contact details. Choose an External audience in Testing for personal Gmail. Add each intended address as a test user. Under Data Access, add `https://www.googleapis.com/auth/gmail.readonly` for the initial connection. This is a restricted scope that gives the relay read access to the mailbox, including attachments. The implementation fetches an Inbox window. Testing-mode refresh tokens typically expire in seven days. Reconnect the same Google address when required.
4. Under Clients, create a **Web application**. Use the exact authorized redirect URI below, with no trailing slash.

   `https://relay.example.com/oauth/google/callback`

5. Enter the project ID, OAuth client ID and client secret in the signed-in relay. Check **Authenticated Pub/Sub setup completed** only if the subscription and its permissions were created. Keep credentials out of chat, command arguments, screenshots and source control.
6. Select **Connect Gmail** and authorize one address at Google. Repeat for other accounts. A successful connection lists the Google-confirmed email. A watch is renewed daily and each successful snapshot schedules another check in 30 minutes while a watch is active. Another update can move that deadline. An expired or inactive watch uses a 15-minute interval. **Watch active** confirms that Google accepted the watch. A real delivery test is still needed to establish end-to-end push.

## If Google sends you back to the dashboard without a mailbox

Open the dashboard again, choose **Connect Gmail** and complete approval in the same browser tab. Each authorization code is single-use. If a connection fails, look under Gmail for the message shown to the signed-in owner. It identifies the stage that failed and excludes provider response text. Share only that message for troubleshooting. Keep callback URLs, authorization codes and credentials private. A failure to establish the watch alone triggers periodic checks and should still leave the address visible.

## If Pub/Sub cannot find a permitted storage region

New projects can briefly report that no region is allowed while Google initializes the project's location policy. **Resume setup** retries this specific failure for up to 210 seconds of backoff. A successful run confirms the subscription topic, push endpoint, service account and OIDC audience. Repeating the resume command checks resources, reasserts the necessary IAM bindings, and avoids duplicate projects or subscriptions.

If the location error persists, read the project's effective policy with `gcloud org-policies describe gcp.resourceLocations --project=PROJECT_ID --effective`. The script also prints a link to the policy in Google Cloud Console. Consult the project administrator for a genuine restriction. No billing or location-policy changes are needed to retry. See [Pub/Sub resource location restrictions](https://docs.cloud.google.com/pubsub/docs/resource-location-restriction). An accepted subscription still requires a live watch and delivery test.

## Add the iPhone

1. Choose the Gmail address in **Apple Mail access** and name the phone. Create one app password for this device and this mailbox. New usernames contain eight lowercase letters. The 16-character password contains an uppercase letter, a lowercase letter, a digit and a symbol. Use **Copy** beside each value, or type the four password groups with no spaces. Copy the password before closing the dialog. The initial device binding must happen within 15 minutes. If you lose the password, revoke that login and issue another.
2. In Settings → Apps → Mail → Mail Accounts → Add Account, choose **Microsoft Exchange**. Use the address shown in the dialog and **Configure Manually**. Use your own server (for example, `relay.example.com`), SSL on, Domain blank, and the generated username and password. Do not use the Google password. Leave only Mail enabled. No profile installation, remote wipe or management enrollment is required.
3. Open the Inbox once. Allow Mail notifications in iOS. Under **Settings → Apps → Mail → Notifications → Customize Notifications**, select the relay account and turn on **Alerts**. The relay pushes changes to Mail via Exchange ActiveSync Ping. iOS controls how alerts appear. Do not force-quit Mail.
4. For a clean test, have a new uniquely titled message with a small PDF arrive at one linked account while the iPhone is locked. Refresh the dashboard, expand **Recent activity** under that Gmail address and verify that only the intended Inbox changed. Open the PDF and save it to Files. **Sync now** is a manual diagnostic. The test composer always targets the synthetic mailbox.
5. **Revoke** removes one login and closes its waiting Ping. **Disconnect** drops local access, mail cursors and all device logins for that mailbox. Remove the Exchange account on the phone to clear local copies. To revoke the Google grant too, remove Mail Relay from [Google account connections](https://myaccount.google.com/connections). A disconnected Gmail watch can continue until it expires. The relay ignores events for disconnected addresses.
