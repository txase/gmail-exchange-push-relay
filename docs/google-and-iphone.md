# Connect Gmail and your mail app

[Deploy Mail Relay and approve your passkey](deployment.md) first. Sign in on your own relay. The dashboard opens **Set up Google Cloud** automatically. Use a computer for Google setup. You need one Google Cloud project for the relay. Each Gmail address you connect grants its own access.

## 1. Choose how many accounts you need

**This choice is permanent for the Google project.** Use one of the two paths below. If you might add another Gmail address later, choose External now. Switching between Personal and External requires a different project. **Change Google setup** is available only when no mailboxes are linked.

### One Google account only

1. Select **Only my Google account (Personal)** and choose **Continue**. Click **Copy redirect URI**.
2. Follow the [Google Personal setup](https://console.cloud.google.com/auth/overview/personal) link. Use a new dedicated project, choose **Web application** and paste the URI under **Authorized redirect URIs**. Complete Google's prompts and download the client JSON while the secret is visible.
3. Select that file under **Import web client JSON**. The dashboard checks the redirect URI, fills in the project ID and credentials and prepares a Cloud Shell script for this existing project. If entering credentials manually, type Google's project ID and click **Prepare push check**.

[Google's Personal mode](https://support.google.com/cloud/answer/15544987#personal-mode-onboarding) avoids the seven-day test-user expiry. Even other owners of that project cannot authorize a second account. If the option is unavailable or you want more accounts, use the External path with a new project.

### One or more Google accounts

Keep **One or more accounts (External)** selected. Choose **New project** to generate an ID and a script. Save the ID for retries. If the project already exists, choose **Use an existing project**, enter its ID and choose **Resume setup**.

## 2. Run the Cloud Shell script once per project

Review the generated block and choose **Copy for Cloud Shell**. Paste it into [Google Cloud Shell](https://shell.cloud.google.com/) signed in as the project owner. Wait for **Test event sent**. The script publishes a single test message without email data. Your relay checks the Google signature, the service account, the project, the subscription, the destination and a one-time value from the script. The dashboard advances automatically once it receives the event. **Check now** repeats the status check without sending another event.

If interrupted after project creation, open **Having trouble?** and choose **Resume setup**. Run the newly copied script. Each check lasts one hour and replaces the previous check. You need permission to publish on this project’s topic. If the project was never created, choose **Change setup** and start again.

The script enables Gmail, IAM and Pub/Sub. It creates a `gmail-relay` topic, grants Gmail publisher access, creates a dedicated push service account and allows the project's Pub/Sub service agent to mint tokens for it. The `gmail-relay-push` subscription uses your relay's HTTPS URL ending in `/push/gmail` for both the endpoint and the OIDC audience. The OAuth client, Gmail watch and topic must use the same project.

The script leaves billing, location policy and your default project unchanged. If Google requires billing or blocks Pub/Sub, enable the Gmail API and select **Continue with polling** under **Having trouble?** for 15-minute checks. This setting applies to all linked addresses. You need the authenticated subscription for instant delivery. [Google Pub/Sub pricing](https://cloud.google.com/pubsub/pricing) is separate from Cloudflare.

### External projects only

1. Return to **Create a web client** in the dashboard and click the project-specific **Google Auth Platform** link. The script has already created the project.
2. Enter the app name and contact details. Choose **External** for personal Gmail and leave the app in **Testing**. Under **Audience**, add each address as a test user. In **Data Access**, add `https://www.googleapis.com/auth/gmail.modify`.
3. Under **Clients**, create a **Web application**. Paste the dashboard's **Copy redirect URI** value under **Authorized redirect URIs**, with no extra slash. Download the client JSON while the secret is visible. Import it in the relay or enter the client ID and secret manually.

Google's [External Testing refresh tokens](https://developers.google.com/identity/protocols/oauth2#expiration) for Gmail typically expire after seven days. Reconnect each address when required. Review Google's [verification requirements](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification) before changing publishing status. A Workspace administrator can also restrict Gmail access.

## 3. Connect Gmail

1. After the push check succeeds or you choose polling, select **Save Google configuration**. The browser reads the JSON locally. The relay receives the selected values on save and encrypts the secret. Keep the downloaded file private and outside the checkout.
2. Select **Connect Gmail**, sign in at Google and approve the requested access. For Personal mode, use the account that created the app. Google asks for `gmail.modify` so your connected devices can read, organize, draft and send mail. For an External project, select **Add account** to connect another address. Each address needs its own consent.
3. Verify the address and [add your mail app](#add-your-mail-app). **Push active** means Google accepted the [Gmail watch](https://developers.google.com/workspace/gmail/api/guides/push). Verify actual push with a new message. The relay renews the watch daily and schedules a fallback check 30 minutes after the latest successful snapshot while the watch is active. Inactive watches use a 15-minute interval.

## Add your mail app

Use **Microsoft Exchange** with manual setup, the displayed hostname and the generated login. If asked for a server path, the ActiveSync endpoint is `/Microsoft-Server-ActiveSync`. Apple Mail on iPhone is the tested client. Exchange Web Services and clients requiring Microsoft 365 sign-in are outside the scope of this relay.

[Apple Mail on Mac](https://support.apple.com/guide/deployment/integrate-with-microsoft-exchange-dep158966b23/web) uses a different Exchange protocol. Choose **System Settings → Internet Accounts → Add Account → Google** and enable Mail. The Mac syncs with Gmail directly and won’t appear under **Devices**. Leave your iPhone’s relay login in place.

### Apple Mail on iPhone

1. In **Add your mail app**, choose the Gmail address and name the phone. For another device, use **Devices → Add device**. Create one app password for this device and this mailbox. New usernames contain eight lowercase letters. The 16-character password contains an uppercase letter, a lowercase letter, a digit and a symbol. Use **Copy** beside each value, or type the four password groups with no spaces. Copy the password before closing the dialog. The initial device binding must happen within 15 minutes. If you lose the password, revoke that login and issue another.
2. In Settings → Apps → Mail → Mail Accounts → Add Account, choose **Microsoft Exchange**. Use the address shown in the dialog and **Configure Manually**. Use the displayed server hostname without `https://`, SSL on, Domain blank, and the generated username and password. Do not use the Google password. Leave only Mail enabled. No profile installation, remote wipe or management enrollment is required.
3. Open the Inbox once. Allow Mail notifications in iOS. Under **Settings → Apps → Mail → Notifications → Customize Notifications**, select the relay account and turn on **Alerts**. The relay pushes changes to Mail via Exchange ActiveSync Ping. iOS controls how alerts appear. Do not force-quit Mail.
4. Watch the checks under the login details. Closing the dialog clears the password and leaves the checks on the page. The dashboard checks for this device's Exchange login, Inbox sync and a listener for Inbox changes. With push configured it also checks for an active Gmail watch and a verified Gmail update. These two Gmail checks are shared by all devices on the mailbox. A watch can trigger its own notification. Select **Done** when ready. If Mail stops listening, expand the device under **Devices** and select **Check push** to check again.
5. Lock the iPhone and have someone send a new message to the connected address. Look for the Mail alert. You can close the dashboard. Mail keeps syncing on its own.

If the alert is missing, expand the mailbox on the dashboard and check [Inbox delivery](mail.md#checking-delivery). Under **Devices**, **Check setup** shows progress until the first Inbox sync. After that, **Check push** can help diagnose a missing listener or first Google update.

## Remove a device or mailbox

- To stop one login, expand the device under **Devices** and choose **Revoke**. Remove the Exchange account on the phone to clear local copies.
- To remove an entire address, choose **Manage account → Disconnect**. This clears the relay's mailbox state and all logins for that address. Reconnecting later requires new device logins. Your messages remain in Gmail.
- To withdraw Google's authorization as well, remove the relay from [Google account connections](https://myaccount.google.com/connections). The relay ignores notifications for disconnected addresses even if the watch has yet to expire.

## If Google sends you back to the dashboard without a mailbox

Open the dashboard again, choose **Connect Gmail** and complete approval in the same browser tab. Each authorization code is single-use. If a connection fails, look near the top of the dashboard for the message shown to the signed-in owner. It identifies the stage that failed and excludes provider response text. Share only that message for troubleshooting. Keep callback URLs, authorization codes and credentials private. A failure to establish the watch alone triggers periodic checks and should still leave the address visible.

## If Pub/Sub cannot find a permitted storage region

New projects can briefly report that no region is allowed while Google initializes the project's location policy. **Resume setup** retries this specific failure for up to 210 seconds of backoff. A successful run confirms the subscription topic, push endpoint, service account and OIDC audience. Repeating the resume command checks resources, reasserts the necessary IAM bindings, and avoids duplicate projects or subscriptions.

If the location error persists, read the project's effective policy with `gcloud org-policies describe gcp.resourceLocations --project=PROJECT_ID --effective`. The script also prints a link to the policy in Google Cloud Console. Consult the project administrator for a genuine restriction. No billing or location-policy changes are needed to retry. See [Pub/Sub resource location restrictions](https://docs.cloud.google.com/pubsub/docs/resource-location-restriction). An accepted subscription still requires a live watch and delivery test.
