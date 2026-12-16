# Phase 2 · Managed Android recovery

This pilot targets one ManageEngine Mobile Device Manager Plus Cloud tenant per Worker. Ordinary pairing grants no management rights. The USB pilot and simulator remain separate. No provider account or physical device has been verified.

## Before enabling commands

1. Check the tenant's [edition and licensing](https://www.manageengine.com/mobile-device-management/articles/how-much-does-mdm-cost.html) and [Cloud API permissions](https://www.manageengine.com/mobile-device-management/help/api/cloud/api-index.html). Confirm inventory READ and CREATE access, regional endpoint, Zero-touch support and managed app distribution with the administrator. Record the tenant, plan and test date privately. A published free tier alone does not establish entitlement.
2. Use a dedicated company-owned [fully managed Android](https://www.manageengine.com/mobile-device-management/help/enrollment/mdm_android_device_management.html) phone. Check the management mode in the provider console. Corporate ownership alone is insufficient. Have the administrator configure managed distribution, recovery accounts and any FRP policy in the EMM. Use a stable signing key for distribution. This Worker does not provision devices or change policies.
3. Back up D1. Apply the updated cloud/schema.sql using the existing D1 execute procedure in [Cloud Android](CLOUD_ANDROID.md) before deploying the new Worker and rebuilt assets. The schema adds tables, indexes and triggers without replacing existing data. Run `npm.cmd run prepare-ui --prefix cloud` and `node cloud/test.mjs`. Skip owner setup on existing accounts.
4. Pair under administrator supervision. Match the owner, full paired phone ID, physical serial, unique asset tag and provider enrolment. Compare [device details](https://www.manageengine.com/mobile-device-management/help/api/cloud/devices-get-device-details.html) with the physical phone. Use the provider's exact registered_time value and preserve long device IDs as strings. Never rely on model name or the dashboard's abbreviated ID alone.
5. A trusted D1 administrator inserts one assignment using the template below. Substitute verified values privately. Include only approved actions supported on this phone. Enable lost and recover together. The optional erase capability only opens a manual review.

```sql
INSERT INTO managed(device,email,asset,remote,serial,registered,capabilities)
VALUES ('FULL_PAIRED_ID','OWNER_ALIAS','LAB7','123456789','SERIAL','REGISTRATION_MS',
        '["ring","lock","lost","recover"]');
```

6. Set Worker secret MDM_TOKEN to a short-lived Zoho OAuth access token with the minimum inventory permissions. Rotate manually before expiry. Set MDM_REGION to the tenant domain suffix, for example com or eu. Only after approval set MDM_ENABLED to the string "true". Keep tokens out of client assets, shell arguments, logs and Git. Disable by removing MDM_ENABLED. This does not cancel previously submitted actions.

## Device acceptance and reconciliation

| Dashboard action | Provider operation | Evidence required |
| --- | --- | --- |
| Ring | remote_alarm | Audible alarm on the assigned phone |
| Lock | lock | Locked screen and normal authorized unlock |
| Start Lost Mode | enable_lost_mode | Visible lost message and matching provider record |
| End Lost Mode | disable_lost_mode | Normal authorized access restored |
| Request erasure | Local review only | Exact asset confirmation, owner key and unused current authenticator code |

Check [remote commands](https://www.manageengine.com/mobile-device-management/help/security_management/mdm_security_management.html) and [Lost Mode](https://www.manageengine.com/mobile-device-management/help/security_management/lost_device_management.html) for device restrictions. Record model, build, mode, observed result, time and evidence reference for each action. All physical results are currently unverified. The dashboard location feed remains the opt-in Android app's feed.

HTTP 202 means accepted. The published [action status endpoint](https://www.manageengine.com/mobile-device-management/help/api/cloud/action-get-device-action-status.html) describes remote view. This pilot therefore requires administrator reconciliation. While a request is unresolved, duplicate commands and dashboard unlink are blocked. Stop sharing remains available on the phone.

```sql
SELECT id,binding,device,action,datetime(at,'unixepoch') AS requested_utc,status
FROM commands WHERE status NOT IN ('confirmed','failed') ORDER BY at;
```

Match the request to provider history, asset and device evidence. Wait for any in-flight Worker to finish before resolving interrupted checking or sending states. For uncertain delivery, investigate before retrying. Keep unverified outcomes open. Once verified, use the exact request ID, binding and previous status. Substitute failed for confirmed on verified failure or rejected review. Include the administrator and evidence reference in detail, which the owner can read. Check exactly one row changed.

```sql
UPDATE commands SET status='confirmed',detail='Admin AB verified ticket LAB-123'
WHERE id='COMMAND_UUID' AND binding='BINDING_ID' AND status='pending';
```

An erase review never sends a wipe. Reject stale requests. Any actual erasure needs independent authorization, fresh administrator authentication and explicit confirmation in the provider console. Do not erase during the Phase 2 acceptance test.

Verify the dashboard status and Recovery activity after each step. For a supervised reset of the same asset, use the [Phase 3 reset trial](RESET_TRIAL.md) and keep the original pairing until the transfer completes. For ownership transfer, resolve outstanding requests, unlink the old pairing to revoke uploads and delete its fixes and trials, then pair with fresh credentials and verify a new assignment. Unlinking does not remove EMM management. Command history, retired public keys and audit entries remain in D1. Protect database administrator access because administrators can modify these records.
