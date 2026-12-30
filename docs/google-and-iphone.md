# Connect Gmail and your mail app

[Deploy Mail Relay and approve your passkey](deployment.md) first. Open **Gmail → Set up a dedicated Google Cloud project** on your own relay. Use a computer for Google setup. Start with a test mailbox.

## 1. Choose how many accounts you need

**This choice is permanent for the Google project.** Use one of the two paths below. If you might add another Gmail address later, choose External now.

### One Google account only

1. Select **Only my Google account (Personal)**. Click **Copy redirect URI**.
2. Follow the [Google Personal setup](https://console.cloud.google.com/auth/overview/personal) link. Use a new dedicated project, choose **Web application** and paste the URI under **Authorized redirect URIs**. Complete Google's prompts and download the client JSON while the secret is visible.
3. Select that file under **Import web client JSON**. The dashboard checks the redirect URI, fills in the project ID and credentials and prepares a Cloud Shell script for this existing project. If entering credentials manually, type Google's project ID and click **Resume setup**.

[Google's Personal mode](https://support.google.com/cloud/answer/15544987#personal-mode-onboarding) avoids the seven-day test-user expiry. Even other owners of that project cannot authorize a second account. If the option is unavailable or you want more accounts, use the External path with a new project.

### One or more Google accounts

Keep **One or more accounts (External)** selected. Choose **New project** to generate an ID and a script. Save the ID for retries. If the project already exists, enter its ID and choose **Resume setup**.

## 2. Run the Cloud Shell script once per project

Review the generated block and choose **Copy for Cloud Shell**. Paste it into [Google Cloud Shell](https://shell.cloud.google.com/) signed in as the project owner. Wait for **Push subscription verified**. If interrupted after project creation, reuse the ID with **Resume setup**.

The script enables Gmail, IAM and Pub/Sub. It creates a `gmail-relay` topic, grants Gmail publisher access, creates a dedicated push service account and allows the project's Pub/Sub service agent to mint tokens for it. The `gmail-relay-push` subscription uses your relay's HTTPS URL ending in `/push/gmail` for both the endpoint and the OIDC audience. The OAuth client, Gmail watch and topic must use the same project.

The script leaves billing, location policy and your default project unchanged. If Google requires billing or blocks Pub/Sub, Gmail API access alone supports 15-minute polling. Push requires the authenticated subscription. [Google Pub/Sub pricing](https://cloud.google.com/pubsub/pricing) is separate from Cloudflare.

### External projects only

1. Return to **Authorize Gmail** in the dashboard and click the project-specific **Google Auth Platform** link. The script has already created the project.
2. Enter the app name and contact details. Choose **External** for personal Gmail and leave the app in **Testing**. Under **Audience**, add each address as a test user. In **Data Access**, add `https://www.googleapis.com/auth/gmail.readonly`.
3. Under **Clients**, create a **Web application**. Paste the dashboard's **Copy redirect URI** value under **Authorized redirect URIs**, with no extra slash. Download the client JSON while the secret is visible. Import it in the relay or enter the client ID and secret manually.

Google's [External Testing refresh tokens](https://developers.google.com/identity/protocols/oauth2#expiration) for Gmail typically expire after seven days. Reconnect each address when required. Review Google's [verification requirements](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification) before changing publishing status. A Workspace administrator can also restrict Gmail access.

## 3. Connect Gmail

1. In the relay, check **Authenticated Pub/Sub setup completed** only after the script verifies the subscription. Select **Save Google configuration**. The browser reads the JSON locally. The relay receives the selected values on save and encrypts the secret. Keep the downloaded file private and outside the checkout.
2. Select **Connect Gmail**, sign in at Google and approve the requested access. For Personal mode, use the account that created the app. The initial read-only permission covers the mailbox and attachments. The relay starts with an Inbox window. For External projects, repeat for other test users with **Add or reconnect read-only**.
3. Verify the correct address and **Watch active**, then [add your mail app](#add-your-mail-app). This status means Google accepted the [Gmail watch](https://developers.google.com/workspace/gmail/api/guides/push). Verify actual push with a new message. The relay renews the watch daily and schedules a fallback check 30 minutes after the latest successful snapshot while the watch is active. Inactive watches use a 15-minute interval.

## Add your mail app

Use **Microsoft Exchange** with manual setup, the displayed hostname and the generated login. If asked for a server path, the ActiveSync endpoint is `/Microsoft-Server-ActiveSync`. Apple Mail on iPhone is the tested client. Exchange Web Services and clients requiring Microsoft 365 sign-in are outside the scope of this relay.

### Apple Mail on iPhone

1. Choose the Gmail address in **Mail app access** and name the phone. Create one app password for this device and this mailbox. New usernames contain eight lowercase letters. The 16-character password contains an uppercase letter, a lowercase letter, a digit and a symbol. Use **Copy** beside each value, or type the four password groups with no spaces. Copy the password before closing the dialog. The initial device binding must happen within 15 minutes. If you lose the password, revoke that login and issue another.
2. In Settings → Apps → Mail → Mail Accounts → Add Account, choose **Microsoft Exchange**. Use the address shown in the dialog and **Configure Manually**. Use the displayed server hostname without `https://`, SSL on, Domain blank, and the generated username and password. Do not use the Google password. Leave only Mail enabled. No profile installation, remote wipe or management enrollment is required.
3. Open the Inbox once. Allow Mail notifications in iOS. Under **Settings → Apps → Mail → Notifications → Customize Notifications**, select the relay account and turn on **Alerts**. The relay pushes changes to Mail via Exchange ActiveSync Ping. iOS controls how alerts appear. Do not force-quit Mail.
4. For a clean test, have a new uniquely titled message with a small PDF arrive at one linked account while the iPhone is locked. Refresh the dashboard, expand **Recent activity** under that Gmail address and verify that only the intended Inbox changed. Open the PDF and save it to Files. **Sync now** is a manual diagnostic. The test composer always targets the synthetic mailbox.
5. **Revoke** removes one login and closes its waiting Ping. **Disconnect** drops local access, mail cursors and all device logins for that mailbox. Remove the Exchange account on the phone to clear local copies. To revoke the Google grant too, remove Mail Relay from [Google account connections](https://myaccount.google.com/connections). A disconnected Gmail watch can continue until it expires. The relay ignores events for disconnected addresses.

## If Google sends you back to the dashboard without a mailbox

Open the dashboard again, choose **Connect Gmail** and complete approval in the same browser tab. Each authorization code is single-use. If a connection fails, look under Gmail for the message shown to the signed-in owner. It identifies the stage that failed and excludes provider response text. Share only that message for troubleshooting. Keep callback URLs, authorization codes and credentials private. A failure to establish the watch alone triggers periodic checks and should still leave the address visible.

## If Pub/Sub cannot find a permitted storage region

New projects can briefly report that no region is allowed while Google initializes the project's location policy. **Resume setup** retries this specific failure for up to 210 seconds of backoff. A successful run confirms the subscription topic, push endpoint, service account and OIDC audience. Repeating the resume command checks resources, reasserts the necessary IAM bindings, and avoids duplicate projects or subscriptions.

If the location error persists, read the project's effective policy with `gcloud org-policies describe gcp.resourceLocations --project=PROJECT_ID --effective`. The script also prints a link to the policy in Google Cloud Console. Consult the project administrator for a genuine restriction. No billing or location-policy changes are needed to retry. See [Pub/Sub resource location restrictions](https://docs.cloud.google.com/pubsub/docs/resource-location-restriction). An accepted subscription still requires a live watch and delivery test.
