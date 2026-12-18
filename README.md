# AegisOS

**Android APK and remote dashboard** — [Pair your phone over mobile data](CLOUD_ANDROID.md). The Phase 1 test build uses GitHub Actions, a visible Android location service and Cloudflare Workers with D1.

**Browser pilot** — [Start the private USB test](PAIR_ANDROID.md) for an alternative that requires an open phone page.

## Simulator

A Python phone recovery lab. Simulate two phones in Nairobi, erase the demo phone’s sample data and watch it keep sending synthetic coordinates from a locked setup screen. GPS, the hardware keystore, BLE, the alarm and the operating system are all simulated. No real phone or device permissions are involved.

See the [Android hardware roadmap](ANDROID_ROADMAP.md) for the proposed transition from simulation to a managed test phone.

## Simulator security

The lab allows five registration attempts and 30 login attempts per rolling minute across the local server. At most two password hashes run at once, outside the database lock. There is a persistent cap of 64 owners including the demo account. A busy or full lab returns HTTP 429. Use a fresh demo directory for a separate lab.

Use a directory you control on a filesystem supporting native permissions. On startup the lab restricts the database and known phone state files to their owner (Unix 0600 files and 0700 partition directories, or Windows owner-only ACLs). Use a dedicated data directory for each simulated phone. If an older lab was accessible to others, use fresh synthetic accounts and device identities.

## Run

Use Python 3.11+ with SQLite and Bash (Git Bash on Windows works). No pip install or build step is required.

```sh
./run_demo.sh
```

Open [the console](http://127.0.0.1:8000/) and select **Use demo account** or sign in with **demo@aegis.os** / **demo1234**. The simulator accepts only http://127.0.0.1 on the configured port (default 8000). Do not forward the port or expose it through a proxy. Agents reject remote servers and redirects. Anyone who knows the demo credentials can control both simulators. Use disposable credentials and synthetic data only.

The launcher starts the server and two agents, then stops them on Ctrl+C. It keeps the database and device directories across restarts. Use `PORT=8080 ./run_demo.sh` before first enrolment to choose another port. A saved configuration pins each phone to its server URL. Keep the SQLite file (`AEGIS_DB`, default `aegis.db`) and phone directories together. For an independent clean demo, use a fresh copy of the source files in a separate directory.

### Try the recovery sequence

1. Select **Demo phone** (`AEGIS-DEMO-001`). Its marker follows a seeded random walk within about 2 km of home. **Relay phone** (`AEGIS-HELPER-001`) has a separate identity and data directory. The dashboard refreshes every two seconds.
2. Select **Factory wipe**, check the target and choose **Erase userdata**. Look for `WIPE_SURVIVED` with a GPS fix, `FRP_BLOCKED`, an increased wipe count and continued GPS updates. Run `python3 agent.py status` to check the identity, missing profile and boot log. The simulator models a blocked setup attempt with a file and event.
3. Select **Go offline**. Direct GPS pauses for 24 seconds. The helper’s approximate fix takes over after more than six seconds of silence. Check the queue with `status`. Wait for automatic reconnection or select **Come online**. Queued reports flush in order with fresh signatures. GPS resumes.
4. Select **Unlock**. Only the bound owner can queue this action. The agent emits `FRP_RELEASED` and creates a fresh sample profile and album. The old files are never recovered.

## Architecture

```text
  Owner dashboard ── bearer session ──► server.py ◄──► SQLite
  Leaflet / canvas                      ▲      ▲
                             signed HTTP│      │signed sightings
                      commands + results│      │
                                    demo      helper
                                   agent.py   agent.py
                                      └───► simulated BLE via phone_os_radio/
```

| Simulated partition | Contents | Factory wipe |
| --- | --- | --- |
| userdata/ | profile.json, photos.txt | Removed and replaced with only setup_pending.json |
| firmware/ | identity.json with device ID, secret, mock key, state and counter | Retained and updated |
| firmware/ | config.json with visible owner, model and server binding | Retained |
| firmware/ | queue.jsonl and boot_log.jsonl | Retained |

The wipe routine only removes a simulator userdata directory containing recognized files. It refuses unexpected content. The original identity signs every subsequent heartbeat, including after a process restart. Owner passwords are used only for initial authentication. The agent keeps the owner binding and device credential in firmware and discards the need for a stored owner password. The status command omits secrets. Remote commands appear in the event feed and the running agent prints their names.

The demo uses a shared directory as a simulated radio. Each phone publishes a token derived from a simulated key and a ten-second time slot. A helper reads the target’s fresh token and submits its own coordinates with synthetic RSSI. The server accepts only same-owner reports from a different enrolled phone and ignores sightings while direct GPS is fresh. Relay fixes update `fix_at` without advancing `last_seen`. The online dot uses a separate 15-second direct-heartbeat threshold. A device can therefore appear online briefly while showing a relay fix.

## Manual operation

Start each long-running process in its own terminal. On Windows substitute `python` for `python3` if needed.

```sh
python3 server.py
python3 agent.py --demo-owner run --hardware-id LAB-1 --data-dir phone_os_lab --scenario stolen --radio-dir phone_os_radio
python3 agent.py run --demo-owner --hardware-id LAB-2 --data-dir phone_os_peer --name Helper --relay-for LAB-1 --radio-dir phone_os_radio
python3 agent.py --data-dir phone_os_lab status
python3 agent.py wipe --data-dir phone_os_lab
```

Use one running agent per directory. For a reproducible standalone wipe, stop that agent, run the wipe command and restart it. A running agent also checks for a changed wipe counter each tick. Use the dashboard for coordinated live actions. Registration accepts a fresh email and a password of at least eight characters. Pass `--owner-email` and `--owner-password` together instead of `--demo-owner` to enrol a new directory with that owner. Command-line arguments may be visible in shell history or process lists.

Run `python3 agent.py --help` for options. The default home is −1.2921, 36.8219. Adjust `--home-lat`, `--home-lon`, `--seed`, `--speed`, `--battery`, `--interval` and `--offline-seconds` for repeatable scenarios. The stolen scenario emits SIM and theft events on boot, moves faster and occasionally reports tampering. Without a radio directory, `--relay-for` assumes the target is nearby.

## API sketch

All endpoints use JSON. Successful requests return HTTP 200. Times use Unix seconds. Owner routes require `Authorization: Bearer <token>` after login or registration.

| Method and path | Request or effect |
| --- | --- |
| POST /api/register, /api/login | email, password → token and email |
| GET /api/me, POST /api/logout | Inspect or revoke the session |
| POST /api/enroll-code | Issue a single-use code valid for ten minutes |
| GET /api/devices, /api/devices/{id} | Owner-scoped list or detail, including _online |
| GET /api/devices/{id}/history, /events, /commands | Newest first, optional ?limit=1 through 500 |
| POST /api/devices/{id}/commands | type → pending command and COMMAND_QUEUED |
| DELETE /api/devices/{id} | Remove binding and associated server records. Local files remain |
| POST /api/device/enroll | code, hardware_id, model, firmware_version, fingerprint, optional name → device_id and device_secret |
| POST /api/device/heartbeat | lat, lon, accuracy, battery, network, state, wipe_count, source=gps, optional stolen, alarm, event |
| POST /api/device/events | type, detail, optional lat and lon |
| POST /api/device/commands | Poll pending actions and mark sent |
| POST /api/device/command-result | id, detail, optional failed → acked or failed and COMMAND_ACK |
| POST /api/device/ble-sighting | target_hardware_id, lat, lon, accuracy, rssi → eligible ble_relay fix |

Allowed commands are LOCATE, LOCK, UNLOCK, PLAY_ALARM, STOP_ALARM, MARK_STOLEN, MARK_FOUND, FACTORY_WIPE, GO_OFFLINE and COME_ONLINE.

Device POSTs include `X-Device-Id`, `X-Timestamp` (integer Unix seconds) and `X-Signature` (lowercase hexadecimal HMAC-SHA256). The signed bytes are `METHOD\nPATH\nTIMESTAMP\n` followed by the exact body bytes. Enrolment uses the hardware ID and the one-time code as the bootstrap ID and key. Subsequent requests use the assigned device ID and secret. The server rejects timestamps outside five minutes and remembers accepted signatures until expiry. The agent adds a random nonce to distinguish identical polls in one second. Owner passwords use PBKDF2-HMAC-SHA256 with per-account salts and 600,000 iterations. Sessions expire after 24 hours.

## Tests

```sh
python3 -m unittest discover -s tests
```

The suite starts an in-process HTTP server on an ephemeral loopback port with in-memory SQLite and temporary phone directories. It exercises authentication, enrolment, owner isolation, signature checks, replay rejection, commands, wipe survival with the original secret, FRP release, radio rotation, silent-target relay selection and outbox recovery.

## Honest limitations

- **A stock app cannot survive a factory reset.** The partition table here describes ordinary directories. Anyone with filesystem access can alter or remove them. This prototype neither flashes firmware nor enforces a physical setup lock.
- Android post-reset reporting would require manufacturer support, privileged system integration, a locked bootloader and verified boot. Android Enterprise Device Owner enrolment can configure [factory reset protection policy](https://developer.android.com/reference/android/app/admin/FactoryResetProtectionPolicy), which governs unlocking after certain resets. That policy alone does not preserve an app or grant setup-screen location access.
- iOS offers [Managed Lost Mode on supervised devices](https://support.apple.com/guide/business/locate-lock-and-erase-devices-axmc3c3e0b1e/web) and [Activation Lock](https://support.apple.com/guide/deployment/activation-lock-depf4ab94ef1/web). There is no third-party firmware agent here. Activation Lock does not provide a third-party post-wipe GPS feed.
- Real hardware-backed designs would generate non-exportable private keys inside supported hardware such as [Android StrongBox](https://developer.android.com/privacy-and-security/keystore) or Apple Secure Enclave and verify platform attestation where available. This lab stores readable simulated keys and server secrets, and trusts the supplied fingerprint.
- The helper uses a known hardware ID and a shared file. The server trusts the signed helper report without independently proving proximity. There is no real BLE, anonymous crowdsourcing or end-to-end encrypted finding network. The offline command pauses telemetry while leaving command polling available. A genuine network failure prevents polling too. Timestamps reflect server receipt. Lost poll responses can leave commands marked sent, and retries can duplicate reports.
- The console loads Leaflet from unpkg and requests OpenStreetMap tiles for the simulated region. It falls back to a local canvas grid when unavailable. The dashboard keeps its bearer token in memory. Reloading requires sign-in. HTTP is restricted to loopback and is unencrypted. Never enter real credentials or personal locations.
- Production work would require TLS, KMS/HSM-held server keys, attestation, MFA, rate limits, push delivery instead of polling, reliable acknowledgements, retention limits, audited owner transfer, visible consent and independent penetration testing. Keep recovery transparent to legitimate users. Never use the lab to track another person.
#   r e f a c t o r e d - s y s t e m  
 
