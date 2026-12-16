# Pair an Android phone with the private AegisOS dashboard

This first Phase 1 test uses Chrome on Android and a Python process on Windows. No APK, Android SDK, emulator or cloud service is required. Use your own phone and a trusted laptop. The simulator on port 8000 stays separate.

**Limits** — Keep the laptop awake and Chrome open on the phone. Android may suspend a hidden tab or locked screen. USB testing requires a cable for uploads. A mobile-data connection alone cannot reach this local server. This is a foreground test, unsuitable for unattended lost-phone recovery.

## 1. Create a private owner

The Python packages are installed in this checkout under .deps. On a fresh checkout, use Python 3.11+ and run `python -m pip install --target .deps -r requirements-phone.txt` first.

In PowerShell in the AegisOS folder, replace the example address with yours.

~~~powershell
.\Start-Private.cmd --add-owner you@example.com
~~~

Set a unique password of at least 12 characters. Enter the displayed setup key into a time-based authenticator you can access without this phone. Confirm the six-digit code. Keep the setup key private and close the terminal after the test to clear its visible history. No email is sent. The address identifies the owner.

Open [the laptop dashboard](http://127.0.0.1:8765/) and sign in. Use a fresh authenticator code each time. Leave the server window open. On future runs, double-click **Start-Private.cmd** without arguments.

## 2. Connect with Chrome over USB

1. On Android, enable Developer options and USB debugging for this test. Connect a data cable and approve only your own laptop's debugging prompt.
2. On the laptop open Chrome at **chrome://inspect/#devices**. Enable **Discover USB devices**. Once your phone appears, select **Port forwarding**.
3. Forward device port **8766** to **127.0.0.1:8766**. Enable forwarding and click **Done**. Keep the inspection tab open. Leave port 8765 private to the laptop. See [Chrome's port forwarding instructions](https://developer.chrome.com/docs/devtools/remote-debugging/local-server/).
4. Click **Pair Android** on the dashboard. In Android Chrome open **http://127.0.0.1:8766/** and enter the 16-character code, or scan the QR with a trusted scanner that opens Chrome. The code expires in ten minutes. Generating another invalidates the previous one.
5. Tap **Check owner**, verify the email and tap **Pair with this owner**. Tap **Start sharing** and allow location while using the page. Enable precise location if desired. If Chrome asks, allow location for Chrome in Android settings too.

If the phone cannot open the page, confirm the laptop server is running, the USB device is authorized and the forwarding indicator is active. Use the numeric address exactly. A phone on the same Wi-Fi alone cannot reach the USB test address.

## 3. Verify and stop

- Compare the coordinates and accuracy to your actual position. The dashboard polls every ten seconds. **View on OpenStreetMap** sends the coordinates to that site only when clicked. Browser geolocation may use several sources. It cannot establish a GPS-only fix.
- Check that the capture time advances. Reports run about every 20 seconds plus time to obtain a fix. The dashboard marks a fix older than 90 seconds as last known, even if it just arrived. Battery and network details depend on browser support.
- Disable port forwarding temporarily while leaving both pages open. Wait for the queue count to rise and the dashboard to show a stale fix. Restore forwarding and check that the count returns to zero and a recent fix arrives. Up to 500 observations are held in browser storage. Avoid clearing site data during the test.
- **Stop sharing** pauses collection and retries. Previously queued observations resume on the next start. **Forget pairing and clear queue** deletes the browser key and pending observations. **Unlink** on the dashboard revokes that key and deletes uploaded location history. The audit retains the device identifier and action times.
- Sign out, disable forwarding and revoke USB debugging authorizations after testing. Stop the server with Ctrl+C. Protect the Windows account and disk. The .private folder contains the SQLite database, location history and authenticator secrets in readable form. Keep it out of shared folders and backups accessible to others.

## Optional trusted HTTPS setup

If you already operate a trusted HTTPS reverse proxy on the server host, start with e.g. `.\Start-Private.cmd --phone-url https://phone.example.org`. Substitute your actual dedicated origin. Forward only that origin to 127.0.0.1:8766, preserve its original Host header, use a valid certificate, disable caching and request body logs, and limit access and request rates. The flag configures the pairing URL and origin check. It does not provision DNS, TLS or hosting. Never publish the owner listener or the simulator. Switching origins requires new pairing. No proxy or remote service has been configured or tested here.

## Verification scope

Run the following in PowerShell with Node 22+ available for the phone script test.

~~~powershell
$env:PYTHONPATH = ".deps"
python -m unittest discover -s tests -v
~~~

The automated tests use temporary databases and synthetic coordinates. The browser test uses Node WebCrypto and simulated browser storage, location and connectivity. Hardware verification, persistent Android notifications, Android Keystore and operation while the laptop sleeps remain open.
