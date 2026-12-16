"use strict";
const $ = id => document.getElementById(id);
const date = t => t ? new Date(t*1000).toLocaleString() : "Never";
let token = sessionStorage.getItem("owner"), expiry, refreshing = false, previous;
function signedOut() {
  document.getElementById("recovery")?.close();
  token = null;
  sessionStorage.clear();
  $("home").hidden = true;
  $("login").hidden = false;
  $("devices").replaceChildren();
  $("audit").replaceChildren();
  hideCode();
}
function hideCode() {
  $("qr").hidden = true;
  $("code").textContent = "";
  $("canvas").width = 0;
  clearTimeout(expiry);
}
async function api(path, method="GET", data) {
  const r = await fetch("/api/"+path, {method, headers:{"Authorization":"Bearer "+token,
    "Content-Type":"application/json"}, body:JSON.stringify(data), signal:AbortSignal.timeout(12000)});
  const result = await r.json();
  if (r.status === 401) signedOut();
  if (!r.ok) throw new Error(result.error);
  return result;
}
function action(fn) {
  return async e => {
    e?.preventDefault();
    $("error").textContent = "";
    try { await fn(); } catch (err) { $("error").textContent = err.message; }
  };
}
function add(parent, tag, text, style="") {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = style;
  parent.append(node);
  return node;
}
const commands = {ring:"Ring",lock:"Lock",lost:"Start Lost Mode",recover:"End Lost Mode",erase:"Request erasure"};
function confirmCommand(d,key) {
  const {asset,binding} = d.management;
  const dialog = add(document.body,"dialog","");
  dialog.id = "recovery";
  dialog.onclose = () => dialog.remove();
  const form = add(dialog,"form","");
  add(form,"h2",commands[key]+" · "+asset);
  add(form,"p",d.name+" · "+d.id.slice(0,6));
  const data = {binding,action:key};
  if (key==="erase") {
    add(form,"p","An administrator must review this request. Erasing removes phone data and stops reporting. Use a new authenticator code.","stale");
    for (const [name,label] of [["confirm","Type ERASE "+asset],["password","Owner key"],["otp","Authenticator code"]]) {
      const input = add(add(form,"label",label),"input","");
      input.name = name;
      input.type = name==="password" ? "password" : "text";
      input.autocomplete = name==="otp" ? "one-time-code" : "off";
      input.required = true;
    }
  } else {
    add(form,"p","Send this command to the managed phone? Check recovery activity for the result.");
  }
  const cancel = add(form,"button","Cancel","quiet");
  cancel.type = "button";
  cancel.onclick = () => dialog.close();
  const submit = add(form,"button",commands[key]);
  form.onsubmit = action(async () => {
    submit.disabled = true;
    Object.assign(data,Object.fromEntries(new FormData(form)));
    dialog.close();
    try {
      await api("devices/"+d.id+"/commands","POST",data);
    } catch (error) {
      if (error.message.includes("(403)")) throw new Error("Check permission and use a fresh authenticator code for erasure.");
      if (error.message.includes("(400)")) throw new Error("Check the asset confirmation and required fields.");
      throw new Error("Check recovery activity before retrying. "+error.message);
    }
    await refresh();
  });
  dialog.showModal();
}
function managedControls(card,d) {
  const {asset,actions,history} = d.management;
  add(card,"h3","Managed recovery · "+asset);
  const busy = history.length && !["failed","confirmed"].includes(history[0].status);
  if (!actions.length) add(card,"p","No recovery actions enabled.");
  if (busy) add(card,"p","Resolve the current request before sending another command or unlinking.");
  else for (const key of actions) {
    add(card,"button",commands[key],key==="erase" ? "quiet stale" : "").onclick = () => confirmCommand(d,key);
  }
  for (const item of history) {
    add(card,"p",date(item.at)+" · "+commands[item.action]+" · "+item.status+" · "+item.detail,
      ["failed","uncertain"].includes(item.status) ? "stale" : "");
  }
  return busy;
}
function trialReport(trials) {
  const utc = time => time == null ? null : new Date(time*1000).toISOString();
  const seconds = (end,start) => end == null || start == null ? null : Number((end-start).toFixed(3));
  // Only export timeline fields. Keep identifiers, location and administrator notes out.
  return {
    exported_utc:new Date().toISOString(),
    trials:trials.map(t=>({
      scenario:t.scenario, model:t.model, build:t.build, method:t.method,
      status:t.first_fix!=null ? "report_received" : t.verified!=null ? "awaiting_fix" : "awaiting_verification",
      baseline_utc:utc(t.baseline), key_revoked_utc:utc(t.started),
      reset_utc:utc(t.reset_at), connected_utc:utc(t.connected),
      provisioning_utc:utc(t.provisioning), verified_utc:utc(t.verified),
      first_fix_utc:utc(t.first_fix), received_utc:utc(t.uploaded),
      reset_to_connection_seconds:seconds(t.connected,t.reset_at),
      capture_gap_seconds:seconds(t.first_fix,t.baseline),
      receipt_gap_seconds:seconds(t.uploaded,t.baseline),
      upload_delay_seconds:seconds(t.uploaded,t.first_fix)
    }))
  };
}
function showRecovery(card,d) {
  for (const trial of d.recovery || []) {
    const block = add(card,"details","");
    block.open = trial === d.recovery[0];
    const gap = trial.gap == null ? "Waiting for a fresh fix" : "Capture gap · "+trial.gap.toFixed(1)+" s";
    add(block,"summary","Reset trial · "+trial.scenario+" · "+gap);
    add(block,"p",trial.model+" · "+trial.build+" · "+(trial.method || "Reset method pending"));
    const events = add(block,"ol","");
    for (const [label,time] of [
      ["Last pre-reset fix",trial.baseline],["Old key revoked",trial.started],
      ["Reset",trial.reset_at],["Connected",trial.connected],["Provisioning started",trial.provisioning],
      ["New pairing verified",trial.verified],["First new fix",trial.first_fix],["Received",trial.uploaded]
    ]) {
      if (time!=null) add(events,"li",label+" · "+date(time));
    }
    if (trial.first_fix!=null) {
      add(block,"p","Time from last pre-reset capture to receipt · "+(trial.uploaded-trial.baseline).toFixed(1)+" s");
      add(block,"p","First fix upload delay · "+(trial.uploaded-trial.first_fix).toFixed(1)+" s");
    } else if (trial.verified) {
      add(block,"p","On the verified phone, choose Start sharing and allow location and notifications.");
    } else if (trial.ready && d.management) {
      const button=add(block,"button","Verify re-enrolment");
      button.onclick=action(async()=>{
        button.disabled=true;
        try {
          await api("devices/"+d.id+"/verify-recovery","POST",{binding:d.management.binding});
          await refresh();
        } catch (error) {
          throw new Error("Verification incomplete. Check the administrator record and provider assignment. "+error.message);
        } finally { button.disabled=false; }
      });
    } else {
      add(block,"p","Waiting for administrator approval of the new pairing. Leave sharing off.");
    }
  }
  if (d.recovery?.length) {
    add(card,"button","Download reset timelines (JSON)","quiet").onclick=action(()=>{
      const report=trialReport(d.recovery);
      const link=document.createElement("a");
      link.download="reset-trials-"+report.exported_utc.replace(/[:.]/g,"-")+".json";
      link.href=URL.createObjectURL(new Blob([JSON.stringify(report,null,2)],{type:"application/json"}));
      try { link.click(); } finally { setTimeout(()=>URL.revokeObjectURL(link.href),30000); }
    });
  }
}
function show(d) {
  const card = add($("devices"),"section","");
  const recovering = d.recovery?.length && !d.recovery[0].first_fix;
  add(card,"small",recovering ? "Last known · before reset" : !d.fix_at ? "Waiting for first fix" : d.live ? "Recent fix · within 90 seconds" : "Last known · stale",d.live ? "" : "stale");
  add(card,"h2",d.name+" · "+d.id.slice(0,6));
  if (d.fix_at) {
    const coords = d.lat.toFixed(6)+", "+d.lon.toFixed(6);
    add(card,"h2",coords);
    add(card,"p","Captured "+date(d.fix_at)+" · ±"+Math.ceil(d.accuracy)+" m · "+d.source);
    add(card,"p","Last upload "+date(d.last_seen)+" · "+(d.battery == null ? "Battery unavailable" : d.battery+"% battery")+" · "+d.network);
    const link = add(card,"a","View on OpenStreetMap ↗");
    link.href = "https://www.openstreetmap.org/?mlat="+d.lat+"&mlon="+d.lon+"#map=16/"+d.lat+"/"+d.lon;
    link.rel = "noreferrer";
    link.target = "_blank";
    const history = add(card,"details","");
    add(history,"summary","Recent location history");
    history.ontoggle = action(async () => {
      if (!history.open || history.children.length>1) return;
      const fixes = await api("devices/"+d.id+"/history");
      for (const f of fixes) add(history,"p",date(f.at)+" · "+f.lat.toFixed(6)+", "+f.lon.toFixed(6)+" · ±"+Math.ceil(f.accuracy)+" m");
    });
  }
  showRecovery(card,d);
  if (d.management && managedControls(card,d)) return;
  add(card,"button","Unlink","quiet").onclick = action(async () => {
    if (confirm("Revoke this phone and delete its uploaded location history and reset trials?")) {
      await api("devices/"+d.id,"DELETE");
      previous = null;
      await refresh();
    }
  });
}
async function refresh() {
  if (!token || refreshing) return;
  refreshing = true;
  const session = token;
  try {
    const devices = await api("devices");
    const audit = await api("audit");
    if (session !== token) return;
    const snapshot = JSON.stringify([devices,audit]);
    if (snapshot === previous) return;
    previous = snapshot;
    $("devices").replaceChildren();
    if (!devices.length) add($("devices"),"section","No phones paired. Choose Pair Android to get started.");
    devices.forEach(show);
    $("audit").replaceChildren();
    for (const item of audit) add($("audit"),"p",date(item.at)+" · "+item.action+" "+(item.device || "").slice(0,6));
    if (audit[0]?.action === "paired") hideCode();
  } catch (err) {
    previous = null;
    $("devices").replaceChildren();
    $("error").textContent = "Dashboard unavailable. "+err.message;
  } finally { refreshing = false; }
}
async function openHome() {
  $("account").textContent = (await api("me")).email;
  $("login").hidden = true;
  $("home").hidden = false;
  previous = null;
  await refresh();
}
$("login").onsubmit = action(async () => {
  const result = await api("login","POST",{email:$("email").value,password:$("pw").value,otp:$("otp").value});
  token = result.token;
  sessionStorage.setItem("owner",token);
  $("login").reset();
  await openHome();
});
$("logout").onclick = action(async () => { try { await api("logout","POST"); } finally { signedOut(); } });
$("revoke").onclick = action(async () => { await api("revoke","POST"); hideCode(); await refresh(); });
$("close").onclick = hideCode;
$("pair").onclick = action(async () => {
  let {matrix,code,url,expires} = await api("enroll-code","POST");
  if (!matrix && window.qrcode) {
    const qr = window.qrcode(0,"M");
    qr.addData(JSON.stringify({url,code}));
    qr.make();
    const n = qr.getModuleCount();
    matrix = Array.from({length:n+8},(_,y)=>Array.from({length:n+8},(_,x)=>
      x>=4 && y>=4 && x<n+4 && y<n+4 && qr.isDark(y-4,x-4)));
  }
  hideCode();
  $("qr").hidden = false;
  $("code").textContent = code;
  $("url").textContent = url;
  $("hint").textContent = url.startsWith("http:") ? "USB test requires Chrome port forwarding on 8766." : "Check the address before sharing.";
  $("expiry").textContent = date(expires);
  expiry = setTimeout(hideCode, Math.max(0,expires*1000-Date.now()));
  const canvas = $("canvas"), ctx = canvas.getContext("2d");
  canvas.width = canvas.height = matrix.length*6;
  matrix.forEach((row,y) => row.forEach((cell,x) => {
    ctx.fillStyle = cell ? "#000" : "#fff";
    ctx.fillRect(x*6,y*6,6,6);
  }));
});
if (token) action(openHome)();
setInterval(refresh, 10000);
