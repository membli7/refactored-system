# AegisOS Android hardware roadmap

**Status** — Proposed development plan. The [current prototype](README.md) simulates phones, GPS, BLE, firmware and factory resets. No physical Android reset has been tested.

For personal phone recovery, see [Locate my Android phone from my laptop](#7-locate-my-android-phone-from-my-laptop).

## First hardware milestone

Use a dedicated, company-owned phone to demonstrate that management can return after a factory reset and AegisOS can resume authorized location reporting. Record the time between the last pre-reset fix and the first new fix.

**Automatic re-enrolment does not guarantee uninterrupted tracking.** A reset removes ordinary app data. Android Enterprise Zero-touch can retain the device’s organizational assignment outside the phone and initiate provisioning during connected setup. Location reporting from the Factory Reset Protection (FRP) screen remains an open manufacturer-level requirement.

## 1. Development paths

| Approach | What happens after a reset | Effort | Role in AegisOS |
| --- | --- | --- | --- |
| Ordinary Android APK | The app and its local data are removed | Low | Test GPS, authentication and reporting |
| Android Device Owner | Management policies apply while enrolled. Device Owner alone does not restore the app after reset | Medium | Test managed recovery actions |
| Android Enterprise Zero-touch | Eligible registered devices can automatically start re-enrolment during connected setup | Medium | Demonstrate recovery after a reset |
| Manufacturer-integrated recovery service | Capabilities depend on the manufacturer and platform | Very high | Explore authorized setup-screen recovery |

## 2. Proposed architecture

Reuse the owner console and backend from the simulator. Add a native Android app and integrate a supported enterprise mobility management (EMM) provider.

```text
                      AegisOS owner console
                               |
                      AegisOS backend
                         /          \
              HTTPS telemetry       EMM provider
                       |                 |
               AegisOS Android app   Android Device Policy
                       \                 /
                       Company-owned phone

      Factory reset removes local app data and credentials
                               |
                    Connected Android setup
                               |
                   Zero-touch assignment check
                               |
                Management and app provisioning
                               |
               Verify binding and issue new credentials
                               |
                 Authorized reporting resumes
```

Keep the organizational asset record on the server. Treat each new enrolment as a new credential lifecycle. Verify the managed device’s assignment before linking it to an existing asset and retire obsolete credentials. Never assume the simulator’s original secret or a local Android Keystore key survives a physical reset.

## 3. Development phases

### Phase 1 — Connect a real Android phone

**In progress** — The [native Android pilot](CLOUD_ANDROID.md) adds a location foreground service, Keystore signatures, offline queue, GitHub-hosted build and Cloudflare dashboard. The cloud API passed a synthetic pairing and reporting test. Physical mobile-data and outage acceptance remain open. The [private browser pilot](PAIR_ANDROID.md) is a separate local option.

Build a Kotlin app in Android Studio and connect it to a test instance of the existing backend.

- Request appropriate location permissions and show a visible notification while reporting.
- Display the managing organization, enrolled account, reporting state and last successful sync.
- Report real location, accuracy, battery level and network connectivity.
- Generate a signing key with Android Keystore. Check hardware backing where available and adapt the backend to verify device signatures.
- Use HTTPS, individual device credentials and owner-scoped access. Keep public demo credentials and synthetic records separate from physical-device data.
- Queue observations locally during outages, preserve their capture times and upload them after reconnection.
- Log authorized recovery actions and distinguish stale fixes from live updates.

**Exit test** — Verify a real fix on the owner dashboard, interrupt connectivity, reconnect and confirm that queued observations arrive in order. Verify that another owner cannot see the device or issue commands.

### Phase 2 — Add enterprise management

**Pilot implemented locally, hardware acceptance open.** The [enterprise recovery runbook](ENTERPRISE_ANDROID.md) covers the ManageEngine Mobile Device Manager Plus Cloud adapter. Confirm tenant licensing, API access, fully managed Android support, Zero-touch and managed app distribution before enabling it. Command completion requires administrator verification. Erasure is a review request only.

| Simulator feature | Proposed Android equivalent |
| --- | --- |
| `identity.json` | Managed asset record and fresh device credentials per enrolment |
| Firmware owner binding | Server-side organizational assignment and verified enrolment |
| `FACTORY_WIPE` | Authorized enterprise remote wipe |
| `LOCK` | Managed device lock |
| `MARK_STOLEN` | Android Enterprise Lost Mode on supported devices |
| `FRP_BLOCKED` | FRP policy controlling authorized setup accounts after qualifying resets |
| Simulated GPS | Android location services with appropriate authorization |
| Firmware queue | App-private offline queue, subject to erasure on reset |
| Command polling | Managed command delivery and status reporting |

Google’s [Lost Mode documentation](https://developers.google.com/android/management/lost-mode) covers fully managed devices running Android 11 or later and company-owned work-profile devices running Android 13 or later. The device rings for up to five minutes. Location sharing with the administrator begins only after the initial five-minute period if Lost Mode continues.

Android’s [FRP policy](https://developer.android.com/reference/android/app/admin/FactoryResetProtectionPolicy) determines which accounts can provision a device after certain untrusted resets. Reset methods can produce different outcomes. FRP does not supply a GPS feed or restore an application.

**Exit test** — Demonstrate managed lock, visible Lost Mode, authorized recovery and an audit trail. Document which operations the selected provider and phone actually support.

### Phase 3 — Verify post-reset recovery

**Software pilot implemented locally. Physical acceptance remains open.** The [reset trial guide](RESET_TRIAL.md) covers supervised re-pairing, provider checks, key retirement and the owner timeline. Connected and delayed setup have been exercised with synthetic data. The app does not initiate resets or provision itself.

Confirm that an authorized reseller has registered the phone and that a Zero-touch configuration is assigned. A compatible Android version alone is insufficient. Follow [Google’s Zero-touch guidance for IT administrators](https://support.google.com/work/android/answer/7514005?hl=en).

Use only a dedicated test phone approved for erasure. Back up anything needed and verify access to authorized recovery accounts before testing.

1. Record the device model, Android build, management mode, asset ID and last direct location timestamp.
2. Verify that the phone is assigned to the correct organization and receives its management policy.
3. Perform an authorized factory reset and record the reset method and time. Confirm that the sample app data is gone.
4. Connect the phone during setup. Record the organizational notice, any FRP prompt, required user actions and the start of provisioning.
5. Verify that management returns, the app is installed, the asset binding is validated and fresh credentials are issued.
6. Confirm the owner console receives a newly captured location after authorization. Verify the previous credentials are rejected.
7. Record the reporting gap, failures and manual steps. Repeat with network access delayed during setup to establish what depends on connectivity.

**Exit test** — Show a timeline from the last pre-reset fix through re-enrolment to the first post-reset fix. Report any gap explicitly. A cached location is insufficient evidence of recovery.

### Phase 4 — Evaluate a manufacturer partnership

If reporting before setup completes is essential, request an OEM feasibility review covering supported recovery services, privileged integration, verified boot, locked bootloaders, hardware-backed identity, consent, ownership transfer and independent security testing. Require hardware evidence for each proposed capability before promising it to customers.

Keep recovery visible to legitimate users. Exclude covert monitoring, FRP bypasses and unauthorized persistence from the design.

## 4. Equipment and prerequisites

| Item | Recommendation |
| --- | --- |
| Test phone | Dedicated company-owned Android 13+ device approved for reset |
| Development computer | Existing Windows computer and a USB data cable |
| Tooling | Android Studio, Kotlin and Android SDK |
| Connectivity | Wi-Fi and an optional test SIM |
| Backend | Separate HTTPS test environment with restricted accounts |
| Enterprise management | Compatible EMM provider and administrative access |
| Reset recovery | Reseller-confirmed Zero-touch registration and assigned configuration |

## 5. Expected capabilities

| Capability | Earliest target |
| --- | --- |
| Real location, battery and network reporting | Phase 1 |
| Offline queue and reconnect during ordinary outages | Phase 1 |
| Managed remote recovery controls and Lost Mode | Phase 2, subject to provider support |
| Automatic re-enrolment and resumed reporting | Phase 3, subject to eligibility, connectivity and provisioning |
| Continuous GPS while the FRP screen is displayed | Unproven and dependent on OEM support |
| Finding a powered-off phone | Outside this prototype. Requires supported hardware and a compatible finding network |

## 6. First device intake

Start Phase 1 by recording the following details. Verify Zero-touch eligibility before purchasing hardware for Phase 3.

- [ ] Manufacturer and exact model number
- [ ] Android version, build and security patch level
- [ ] Ownership and authorization to enrol and erase the phone
- [ ] Availability of a spare device, backup and recovery accounts
- [ ] Reseller, Zero-touch registration status and EMM provider
- [ ] Test environment URL and responsible administrator

Keep passwords, device secrets and recovery codes out of this document.

## 7. Locate my Android phone from my laptop

**Goal** — If my Android phone goes missing, I can open a browser on my Windows laptop, sign in without the missing phone and check its latest available location. The laptop can be asleep when the phone goes missing. The devices do not need to share Wi-Fi.

### Set up recovery before the phone goes missing

Google Find Hub is the available personal recovery option. It links the phone through the Google Account signed in on the phone. The AegisOS simulator displays synthetic devices only. The separate browser pilot requires an active phone page and reachable server.

1. On the Android phone, confirm the Google Account, set a screen lock and enable Location and Bluetooth.
2. In Settings, search for **Find Hub** and enable **Allow device to be located**. Review **Find your offline devices** and choose the network setting you are comfortable with. Menu names vary by Android version.
3. On the laptop, bookmark [Google Find Hub](https://android.com/find). Sign in with the same Google Account and confirm that the correct phone appears.
4. Prepare a second sign-in method that works without the phone. For example, keep Google two-step verification backup codes in a secure place separate from the phone and this repository.
5. Test while the phone is nearby. Switch it to mobile data while the laptop stays on Wi-Fi. Check the location timestamp and use **Play sound** to confirm that the selected device rings.

See [Google’s setup checklist](https://support.google.com/android/answer/3265955?hl=en) for device-specific requirements and offline finding options.

### If the phone goes missing

1. Open Find Hub on the laptop, sign in and select the phone by name.
2. Check the fix time and accuracy circle. An old location shows where the phone was last detected. Offline finding depends on prior settings and available sightings.
3. Use **Play sound** if the phone may be nearby. Otherwise, use **Mark as lost** to secure it and display a safe alternate contact number.
4. If theft is suspected, avoid confronting anyone. Share relevant information with local authorities and contact the carrier about protecting the SIM.
5. Consider remote erasure only when protecting the data takes priority. **After erasure, Find Hub can no longer show the phone’s location.** See [Google’s lost-device instructions](https://support.google.com/android/answer/6160491?hl=en).

### Planned AegisOS laptop workflow

| Stage | Implementation and acceptance check |
| --- | --- |
| Phase 1 — Pair | Sign in to a private owner account on the laptop. Generate a short-lived, single-use QR code. Scan it in the Android app, display the owner identity and confirm enrolment on the phone. Reject expired or reused codes. |
| Phase 1 — Connect remotely | Use an authenticated HTTPS backend reachable by both devices while the laptop is asleep. Keep the local HTTP simulator and public demo credentials isolated from real phone data. |
| Phase 1 — Locate | Show the selected phone, latest fix time, accuracy, source, battery and last connection. Label stale fixes as last known. Verify that a different account cannot view or control the phone. |
| Phase 1 — Recover account | Test a fresh laptop browser session using an independent second factor. Support revoking a lost laptop session and unlinking a transferred phone. |
| Phase 2 — Secure | Offer ring, lock and Lost Mode where supported by the managed device. Show pending, confirmed and failed actions separately. Require fresh authentication and explicit confirmation before erasure. |
| Phase 3 — Verify recovery | On a dedicated managed test phone, measure the gap after reset. Keep the last known fix visibly dated until verified re-enrolment and a new authorized fix arrive. |

**End-to-end test** — With the laptop asleep, move the enrolled test phone to a second known location using mobile data. Wake the laptop, sign in without the phone and verify a timestamped fix captured during sleep. Disconnect the phone and check that the dashboard stops reporting a live fix. Reconnect it and confirm fresh reporting resumes.

Personal Find Hub recovery is independent of the proposed AegisOS integration. Neither workflow promises continuous tracking through a factory reset. Keep reset tests on a spare, authorized device.
