// Exercise the actual browser script against the temporary Python server.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const [origin, code] = process.argv.slice(2);
const elements = {};
let saved, offline = true, ready, captures = 0;
const initialized = new Promise(resolve => ready = resolve);
const db = {
  transaction() {
    const tx = {objectStore: () => ({
      get: () => ({result: saved}),
      put: value => { saved = structuredClone(value); return {}; }
    })};
    setImmediate(() => { tx.oncomplete(); ready(); });
    return tx;
  }
};
const context = vm.createContext({
  document: {getElementById: id => elements[id] ??= {}},
  history: {replaceState() {}}, location: {hash:""}, isSecureContext:true,
  navigator: {
    locks: {request: (name, opts, cb) => cb(true)},
    geolocation: {getCurrentPosition: ok => ok({
      coords: {latitude:1, longitude:2, accuracy:10}, timestamp:Date.now() - (captures++ ? 0 : 200000)
    })}
  },
  indexedDB: {open() {
    const req = {result:db};
    setImmediate(() => req.onsuccess());
    return req;
  }},
  crypto, btoa, TextEncoder, AbortController, setTimeout, clearTimeout,
  fetch: (path, opts) => {
    if (offline && path === "/fix") throw new Error("disconnected");
    return fetch(origin + path, opts);
  }
});
vm.runInContext(fs.readFileSync(__dirname + "/../dashboard/phone.js", "utf8"), context);
(async () => {
  await initialized;
  elements.code.value = code;
  await elements.check.onclick();
  await elements.confirm.onclick();
  assert.equal(saved.key.extractable, false);
  assert.equal(captures, 0);
  await vm.runInContext("running = true; tick(generation)", context);
  assert.equal(saved.queue.length, 1);
  offline = false;
  await vm.runInContext("clearTimeout(timer); tick(generation)", context);
  elements.stop.onclick();
  assert.equal(saved.queue.length, 0);
  assert.equal(saved.seq, 2);
  assert.ok(saved.sync);
})().catch(error => { console.error(error); process.exit(1); });
