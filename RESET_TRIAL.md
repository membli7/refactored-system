# Phase 3 · Verify reporting after a managed reset

The goal is to measure when authorized location reporting returns. AegisOS keeps the last known fix on the server. There is no tracking during reset or from the setup screen. The EMM handles provisioning. An administrator verifies the physical phone, the owner checks the new assignment on the dashboard, and the phone user explicitly starts sharing again.

## Prepare the lab

- Use a spare company-owned fully managed phone approved for erasure. Back up required data and check access to authorized recovery accounts and independent owner authentication. Do not use a personal or production phone.
- Confirm reseller registration and the correct organization and assigned configuration in [Android Zero-touch](https://support.google.com/work/android/answer/7514005?hl=en). Confirm the EMM delivers the intended policy and a signed build of the updated app. Record model, build, mode, policy and verification evidence in a private test record.
- Complete [Phase 2 setup](ENTERPRISE_ANDROID.md). Back up D1, apply the updated cloud/schema.sql during a quiet period, rebuild the dashboard and deploy the matching Worker. Use synchronized clocks. Verify that [ManageEngine device details](https://www.manageengine.com/mobile-device-management/help/api/cloud/devices-get-device-details.html) return the corporate Android status, serial, asset tag and a numeric registration time in milliseconds. Do not assume a reset changes the provider's registration timestamp. If it stays unchanged, this pilot will refuse the transfer.
- Resolve all outstanding actions. Capture a recent direct fix and confirm its time and accuracy. Pause sharing and let any uploads finish. Record the full current phone ID and binding from the managed row. Keep identifiers and evidence private.

## Start one trial

Only a trusted D1 administrator runs these templates. Replace placeholders with verified values. Start with `connected`. Repeat later using `delayed` and the replacement phone ID and binding.

**Starting the trial permanently revokes the old signing key** and pauses commands against the old assignment. It does not erase the phone. Do not unlink either device during handover. Unlinking the original removes its locations and trial records.

```sql
INSERT INTO trials(original,binding,build,scenario)
VALUES ('CURRENT_PHONE_ID','CURRENT_BINDING','ANDROID_BUILD','connected');

SELECT original,model,build,scenario,started,baseline
FROM trials WHERE binding='CURRENT_BINDING';
```

Verify the dashboard shows the pre-reset fix as last known. While the old app is still available, a supervised attempt to share a new observation should be refused. Check that the baseline stays unchanged and stop sharing. Record this check before proceeding.

## Observe setup and approve the replacement

1. Use the organization's approved reset procedure. Record the actual reset method and time. Confirm local app data is gone. Record connection time, organizational notice, any FRP prompt, manual steps, failures and provisioning start. For the delayed trial, document the actual time offline before connecting.
2. Verify the correct tenant, fully managed mode, physical serial, tag, policy, new registration and managed app installation. Record whether each step happened automatically. If verification fails, stop and record the reason. Never substitute guessed registration values.
3. Use **Pair Android** to issue a fresh single-use QR. Confirm the owner on the phone. Keep sharing off. Compare the full pairing ID shown in the new app with the server record under that owner. The physical comparison is required because a QR alone cannot prove hardware identity.
4. Record observed times as whole Unix seconds in UTC, except the provider's exact registered_time in **milliseconds**. Store the reference to the private test record in evidence. The following named parameters represent values to bind or substitute in a trusted SQL client.

```sql
UPDATE trials SET reset_at=:reset_seconds, method=:reset_method,
  connected=:connected_seconds, provisioning=:provisioning_seconds,
  evidence=:record_reference, candidate=:new_phone_id,
  remote=:new_provider_device_id, registered=:registration_ms
WHERE binding=:old_binding AND verified IS NULL;
```

Check that one row changed. On the original dashboard card choose **Verify re-enrolment**. The Worker checks the live EMM inventory, event order, same owner, unused new pairing and registration. A delayed trial requires a connection time strictly later than the reset time. A successful transaction rotates the binding, moves existing location history and retires the original phone entry. The dashboard still labels the old fix as last known.

If the provider check fails, check credentials and inventory. If the new pairing already uploaded a fix, stop sharing and repeat with a fresh pairing. Update the candidate only after another physical comparison. An abandoned trial cannot reactivate the old key. Preserve the evidence before choosing to unlink and start over.

## Measure the result

After verification choose **Start sharing** on the replacement phone. Confirm permission prompts and the visible notification. Compare the new location against a known position. AegisOS filters callbacks from before sharing began and ignores queued captures dated at or before verification. Capture times are signed app observations and depend on the phone clock. A signed timestamp alone cannot prove a physical reset.

The timeline shows the gap from last pre-reset capture to first accepted new capture, and separately the elapsed time to server receipt. Until a qualifying report arrives the gap remains unknown. A delayed upload may already be stale. Preserve both runs before unlinking.

Choose **Download reset timelines (JSON)** on the phone card to save all displayed runs. Compare `reset_to_connection_seconds`, `capture_gap_seconds`, `receipt_gap_seconds` and `upload_delay_seconds`. Missing intervals remain null. The file includes UTC timestamps, model, build and reset method. Keep those fields free of personal details. The export excludes coordinates, pairing IDs and administrator evidence references. Store it alongside your private observation record. A status of `report_received` confirms receipt only. Check the physical observations separately.

```sql
SELECT scenario,model,build,baseline,started,reset_at,method,connected,provisioning,
       verified,first_fix,uploaded,first_fix-baseline AS capture_gap_seconds,
       uploaded-baseline AS receipt_gap_seconds,evidence
FROM trials WHERE current_device=:current_phone_id ORDER BY started;
```

## Evidence status

The local tests use generated signing keys, SQLite, a controlled clock and mocked inventory. Run `node cloud/test.mjs` to repeat them. Neither hardware run is accepted yet. Record both observed timelines, old-key rejection, policy restoration, user actions and any failures before marking the roadmap milestone complete.
