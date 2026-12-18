# AegisOS Phase 1 on Android

For optional managed recovery controls, follow the [Phase 2 runbook](ENTERPRISE_ANDROID.md). Apply the updated schema before upgrading the Worker, even with management disabled.

For a dedicated company-owned phone undergoing a supervised factory reset, use the [Phase 3 trial guide](RESET_TRIAL.md). Keep the old dashboard entry during the trial.

This pilot uses a GitHub-hosted Android build and a private owner dashboard on Cloudflare Workers Free with D1. The browser simulator and USB pilot use separate accounts and databases.

## Owner sign-in and remote erase limits

Apply the updated `cloud/schema.sql` to D1 before deploying the Worker. It adds the
`otp_budget` table. Login fails closed if this table is missing.

After the owner key is verified, each account has five authenticator attempts
in 15 minutes from the first attempt, shared across sign-in and remote erase
confirmation for all devices. Successful sign-in clears the counter. Erase
confirmation consumes an attempt even when successful. A blocked erase
request cannot reach the management provider.
Incorrect or reused codes count. HTTP 429 includes the remaining wait in seconds
in `Retry-After`. Retrying during the wait does not extend it. Use a fresh code
after the wait. If unexpected lockouts recur, investigate possible owner key exposure.

## Connect a phone you own

1. On the Windows account used for provisioning, open **Show-Cloud-Login.cmd** in private. Copy your owner ID and owner key into a password manager. Add the setup key to a separate authenticator you can reach if the phone goes missing. Close the window afterward. The email-shaped owner ID is an alias. It has no inbox.
2. Open the deployed HTTPS dashboard. Enter the owner ID, owner key and a fresh six-digit authenticator code. Each code can be used once. Choose **Pair Android**. Codes expire after ten minutes and a new code replaces the previous one.
3. Transfer only **AegisOS.apk** to the phone by USB. Install it from Files. If Android requires permission to install from this source, turn it back off after installing. Verify the file checksum against the GitHub run. Never send the login file, setup key or QR to someone else.
4. Open AegisOS on Android 9 or newer. Choose **Scan dashboard QR** and allow camera access. Confirm the exact HTTPS address and owner alias, then tap **Pair**. Pairing leaves location sharing off.
5. Enable Android Location. Tap **Start sharing**, grant location while using the app and allow notifications. Choose precise location for better accuracy. Check that the sharing notification is visible. You can stop from the notification or the app.

## Test mobile data and recovery

Turn off phone Wi-Fi, keep mobile data on and move to a known location with a clear view of the sky. Confirm a recent capture and accuracy on the dashboard. Compare the timestamps before and after putting the laptop to sleep. Check history when you return. The map link only sends coordinates to OpenStreetMap when opened.

Disable mobile data briefly and wait for a queued fix. After 90 seconds the old fix should read last known. Reconnect, check the phone's last sync, then verify captured timestamps in history. Android may throttle updates. The app requests GPS and network fixes about every 30 seconds, with up to 500 unsent observations stored privately. It does not resume automatically after a reboot, force stop or service termination. Review sharing on the phone after these events. The app cannot survive uninstall or reset.

**Stop sharing** retains pending fixes for the next start. **Forget this account** removes local keys and queued fixes. **Unlink** on the dashboard revokes upload access and deletes the phone and location rows from the active database. The audit retains device IDs and action times. Sessions expire after 12 hours. Use **Sign out other sessions** if a laptop goes missing.

## Trusted dashboard for Android builds

Before building, verify the exact HTTPS Worker origin against your Cloudflare deployment.
Set the GitHub Actions repository variable `AEGIS_WORKER_ORIGIN` under Settings → Secrets
and variables → Actions → Variables, or export the same environment variable for local Gradle.
Use the format `https://worker.account.workers.dev` without a path or trailing slash.
The origin is public in the APK. Never use a value copied from a pairing QR.
A missing or malformed value stops the build.

Run the AegisOS Android workflow manually on `workload-start` and install the updated APK.
Older APKs retain the previous behavior. A saved pairing for another origin cannot upload
or start sharing. Unlink it in the legitimate dashboard and forget it on the phone before
pairing again. Forgetting deletes queued fixes. Changing deployments requires a new build.

## Build and hosting notes

The GitHub workflow uses a standard Linux hosted runner and an ephemeral debug signing key. Download the APK and SHA256SUMS from the matching run within three days. This is a test build. Another build may require uninstalling and pairing again because the signing key changes. A stable private release key is needed before distribution.

Cloudflare stores locations in D1 with up to 2,880 fixes per phone, plus the latest fix and audit entries. The dashboard shows the last 50. The service can stop responding at free quotas. Mobile carrier charges are separate. The owner verifier is a SHA-256 hash of a randomly generated 256-bit key. The time-based authenticator secret is readable to D1 administrators. Protect Cloudflare access. The Windows DPAPI file in .private is tied to the provisioning user, and anyone running as that user can read both login factors. Keep recovery copies separate. Never commit runtime configuration, credentials or real locations.

### Reproduce on a new account

Use Node 24, Windows PowerShell and authenticated Wrangler. Check the account is Workers Free before creating anything. Create a D1 database named aegisos-phase1. Copy cloud/wrangler.example.jsonc to cloud/wrangler.jsonc and substitute the database UUID. From the project root run the following for a **new** deployment.

~~~powershell
npm.cmd ci --prefix cloud --ignore-scripts
npm.cmd run prepare-ui --prefix cloud
node cloud/test.mjs
npx.cmd wrangler@4.102.0 d1 execute aegisos-phase1 --remote --file cloud/schema.sql --config cloud/wrangler.jsonc
npx.cmd wrangler@4.102.0 deploy --config cloud/wrangler.jsonc
powershell.exe -NoProfile -File cloud/owner.ps1 setup
npx.cmd wrangler@4.102.0 d1 execute aegisos-phase1 --remote --file .private/provision.sql --config cloud/wrangler.jsonc
~~~

Remove the temporary .private/provision.sql file after a successful import. Keep owner.dpapi private. Only run the smoke command on your own test deployment before creating a pairing QR. It replaces any outstanding pairing code, sends synthetic fixes and removes its temporary device. The Android client accepts only the exact origin configured at build time.
