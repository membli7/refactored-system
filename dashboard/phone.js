"use strict";
const $ = id => document.getElementById(id);
const statusText = message => $("status").textContent = message;
const b64 = data => btoa(String.fromCharCode(...new Uint8Array(data)));
let db, state, candidate, running = false, busy = false, generation = 0, timer, pending;

function storage(value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("phone", value === undefined ? "readonly" : "readwrite");
    const store = tx.objectStore("phone");
    const req = value === undefined ? store.get(1) : value === null ? store.clear() : store.put(value, 1);
    tx.oncomplete = () => resolve(req.result);
    tx.onabort = () => reject(new Error("Unable to save phone data"));
  });
}

async function post(path, body, key, epoch) {
  const headers = {"Content-Type":"application/json"};
  if (key) {
    const payload = new TextEncoder().encode(path + "\n" + body);
    headers["X-Signature"] = b64(await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"}, key, payload));
  }
  if (epoch !== undefined && epoch !== generation) throw new Error("Stopped");
  const controller = new AbortController();
  pending = controller;
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(path, {method:"POST", body, headers, signal:pending.signal, redirect:"error"});
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error), {code:response.status});
    return result;
  } finally { clearTimeout(timeout); }
}

function render() {
  $("pair").hidden = !!state;
  $("share").hidden = !state && !candidate;
  $("owner").textContent = state?.owner || candidate?.owner || "";
  $("confirm").hidden = !!state;
  $("start").hidden = !state || running;
  $("stop").hidden = !running;
  $("forget").hidden = !state || running;
  $("sync").textContent = state ? (running ? "Sharing on" : "Sharing off") +
    " · " + state.queue.length + " queued · Last sync " +
    (state.sync ? new Date(state.sync).toLocaleString() : "never") : "";
}

async function action(button, task) {
  button.disabled = true;
  try { await task(); } catch (e) { statusText(e.message); }
  finally { button.disabled = false; }
}

$("code").oninput = () => { candidate = null; render(); };
$("check").onclick = () => action($("check"), async () => {
  const code = $("code").value.trim().toLowerCase();
  const {owner} = await post("/preview", JSON.stringify({code}));
  if (code !== $("code").value.trim().toLowerCase()) return;
  candidate = {owner, code};
  render();
  statusText("Check the owner address before pairing.");
});
$("confirm").onclick = () => action($("confirm"), async () => {
  const pairing = candidate;
  const keys = await crypto.subtle.generateKey({name:"ECDSA", namedCurve:"P-256"}, false, ["sign","verify"]);
  const key = b64(await crypto.subtle.exportKey("spki", keys.publicKey));
  const {device} = await post("/pair", JSON.stringify({...pairing, key, model:"Android · Chrome"}), keys.privateKey);
  const record = {device, owner:pairing.owner, key:keys.privateKey, seq:0, queue:[]};
  await storage(record);
  state = record;
  candidate = null;
  $("code").value = "";
  render();
  statusText("Paired. Location sharing is off.");
});

function stop(message) {
  running = false;
  generation++;
  clearTimeout(timer);
  pending?.abort();
  render();
  statusText(message);
}
$("stop").onclick = () => stop("Sharing stopped. Queued fixes will wait until you restart.");
$("forget").onclick = () => action($("forget"), async () => {
  if (!confirm("Delete the local key and unsent locations? Unlink separately on the laptop to delete uploaded history.")) return;
  await storage(null);
  state = null;
  render();
  statusText("Pairing cleared.");
});

async function tick(epoch) {
  if (!running || epoch !== generation) return;
  if (busy) { timer = setTimeout(() => tick(epoch), 1000); return; }
  busy = true;
  const phone = state;
  try {
    let issue = "";
    if (phone.queue.length < 500) {
      const position = await new Promise(resolve => navigator.geolocation.getCurrentPosition(
        resolve, error => resolve(error), {enableHighAccuracy:true, maximumAge:0, timeout:15000}));
      if (epoch !== generation) return;
      if (position.code === 1) return stop("Location permission denied. Sharing stopped.");
      if (position.coords) {
        const {latitude:lat, longitude:lon, accuracy} = position.coords;
        const battery = await navigator.getBattery?.().catch(() => null);
        if (epoch !== generation) return;
        phone.queue.push(JSON.stringify({device:phone.device, seq:++phone.seq, at:position.timestamp/1000,
          lat, lon, accuracy, source:"browser", battery:battery ? Math.round(battery.level*100) : null,
          network:navigator.onLine ? navigator.connection?.type || "online" : "offline"}));
        await storage(phone);
        render();
      } else issue = "Waiting for a location fix.";
    }
    while (phone.queue.length && epoch === generation) {
      const result = await post("/fix", phone.queue[0], phone.key, epoch);
      if (epoch !== generation) return;
      if (result.seq !== JSON.parse(phone.queue[0]).seq) throw new Error("Missing acknowledgement");
      phone.queue.shift();
      phone.sync = Date.now();
      await storage(phone);
      render();
    }
    if (epoch === generation) statusText(issue || "Synced. Keep this page open.");
  } catch (e) {
    if (epoch !== generation) return;
    if (e.code || e.name === "QuotaExceededError") return stop(e.message + ". Sharing stopped.");
    statusText(phone.queue.length >= 500 ? "Queue full. Capture paused until connected." : "Sync interrupted. Retrying in 20 seconds.");
  } finally {
    busy = false;
    if (epoch === generation) timer = setTimeout(() => tick(epoch), 20000);
  }
}
$("start").onclick = () => {
  running = true;
  render();
  statusText("Requesting location…");
  tick(++generation);
};
async function init() {
  if (!isSecureContext || !navigator.geolocation) throw new Error("Use a trusted HTTPS address or USB localhost.");
  const code = location.hash.slice(1);
  history.replaceState(null, "", "/");
  db = await new Promise((resolve, reject) => {
    const req = indexedDB.open("aegis-private", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("phone");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  state = await storage();
  render();
  if (!state && code) { $("code").value = code; $("check").click(); }
}
navigator.locks.request("aegis-phone", {ifAvailable:true}, async lock => {
  if (!lock) { $("pair").hidden = true; return statusText("Close the other AegisOS phone tab first."); }
  await init();
  await new Promise(() => {});
}).catch(e => statusText(e.message));
