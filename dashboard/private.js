"use strict";
const $ = id => document.getElementById(id);
const date = t => t ? new Date(t*1000).toLocaleString() : "Never";
let token = sessionStorage.getItem("owner"), expiry, refreshing = false, previous;
function signedOut() {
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
function show(d) {
  const card = add($("devices"),"section","");
  add(card,"small",!d.fix_at ? "Waiting for first fix" : d.live ? "Recent fix · within 90 seconds" : "Last known · stale",d.live ? "" : "stale");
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
  add(card,"button","Unlink","quiet").onclick = action(async () => {
    if (confirm("Revoke this phone and delete its uploaded location history?")) {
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
    $("error").textContent = "";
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
