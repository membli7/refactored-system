const endpoints = {
  ring:"remote_alarm", lock:"lock", lost:"enable_lost_mode", recover:"disable_lost_mode"
};

function configured(env) {
  return env.MDM_ENABLED==="true" && !!env.MDM_TOKEN &&
    ["com","eu","in","com.au","jp","ca","cn","sa","uk"].includes(env.MDM_REGION);
}

export function capabilities(env, row) {
  if (!configured(env)) return [];
  const allowed = JSON.parse(row.capabilities);
  return [...Object.keys(endpoints),"erase"].filter(a => allowed.includes(a));
}

// Reserve before contacting the provider. Never retry an ambiguous POST.
export async function dispatch(env, first, row, action, session) {
  const id = crypto.randomUUID();
  const reserved = await first(`INSERT OR IGNORE INTO commands
    SELECT ?,binding,device,email,?,unixepoch(),'checking','Checking enrolment'
    FROM managed WHERE binding=? AND email=? AND device=?
    AND NOT EXISTS(SELECT 1 FROM trials WHERE original=managed.device)
    AND EXISTS(SELECT 1 FROM sessions WHERE hash=? AND email=? AND expires>unixepoch())
    RETURNING id`,id,action,row.binding,row.email,row.device,session,row.email);
  if (!reserved) throw 409;
  async function transition(from,status,detail) {
    const result = await first(`UPDATE commands SET status=?,detail=? WHERE id=? AND status=?
      RETURNING id,status,detail`,status,detail,id,from);
    if (!result) throw 409;
    return result;
  }
  const verified = await verifyAssignment(env,row);
  if (!verified) return transition("checking","failed","Could not verify corporate Android enrolment");
  const {url,headers}=verified;
  if (action==="erase") {
    return transition("checking","review","Administrator review required. No wipe sent");
  }
  await transition("checking","sending","Awaiting provider response");
  const response = await submit(url,headers,action);
  if (response?.status===202) return transition("sending","pending","Accepted by ManageEngine. Awaiting device verification");
  if ([400,401,403,404,405,422,429].includes(response?.status))
    return transition("sending","failed","Provider rejected request ("+response.status+")");
  return transition("sending","uncertain","Check provider history before retrying");
}

export async function verifyAssignment(env,row) {
  if (!configured(env)) return;
  const url = `https://mdm.manageengine.${env.MDM_REGION}/api/v1/mdm/devices/${row.remote}`;
  const headers = {Accept:"application/json",Authorization:"Zoho-oauthtoken "+env.MDM_TOKEN};
  let device;
  try {
    const result = await fetch(url,{headers,redirect:"error",signal:AbortSignal.timeout(4000)});
    if (result.ok) device = await result.json();
  } catch { /* No action has been submitted. */ }
  if (!device || device.os?.platform_type !== "android" || String(device.owned_by)!=="1" ||
      device.managed_status!==2 || device.serial_number!==row.serial ||
      String(device.registered_time)!==row.registered || device.asset_tag!==row.asset) {
    return;
  }
  return {url,headers};
}

async function submit(url,headers,action) {
  try {
    return await fetch(url+"/actions/"+endpoints[action],{
      method:"POST",headers:{...headers,"Content-Type":"application/json"},
      body:JSON.stringify(action==="lost" ? {lock_message:"This phone is lost. Please return it to the managing organization."} : {}),
      redirect:"error",signal:AbortSignal.timeout(4000)
    });
  } catch { /* Delivery unknown. Require reconciliation before another action. */ }
}
