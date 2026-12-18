import {capabilities,dispatch,verifyAssignment} from "./management.mjs";
const OTP_LIMIT = 5, OTP_WINDOW = 15 * 60;
class OtpLimited extends Error {
  constructor(seconds) { super("Too many sign-in attempts"); this.seconds = seconds; }
}
const encode = s => new TextEncoder().encode(s);
const hex = bytes => Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2,"0")).join("");
const token = () => hex(crypto.getRandomValues(new Uint8Array(32)));
export const hash = async s => hex(await crypto.subtle.digest("SHA-256",encode(s)));
const decode = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
function check(ok, status=400) { if (!ok) throw status; }
function field(value, size=512) {
  check(typeof value === "string" && value.length > 0 && value.length <= size);
  return value;
}
export async function otp(secret, step) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setUint32(4,step);
  const key = await crypto.subtle.importKey("raw",decode(secret),{name:"HMAC",hash:"SHA-1"},false,["sign"]);
  const mac = new DataView(await crypto.subtle.sign("HMAC",key,bytes));
  return String((mac.getUint32(mac.getUint8(19)&15)&0x7fffffff)%1000000).padStart(6,"0");
}
async function verify(pub, sig, data) {
  try {
    const key = await crypto.subtle.importKey("spki",decode(pub),{name:"ECDSA",namedCurve:"P-256"},true,["verify"]);
    check(await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},key,decode(sig),encode(data)),403);
    if (data.startsWith("/pair\n")) {
      const canonical=await crypto.subtle.exportKey("spki",key);
      check(pub===btoa(String.fromCharCode(...new Uint8Array(canonical))),403);
    }
  } catch { throw 403; }
}
async function reserveOtpAttempt(first, email) {
  // Reserve before checking the code. A single D1 write serializes concurrent
  // attempts across isolates. Denied requests never extend the lockout.
  const budget = await first(`INSERT INTO otp_budget(email,attempts,expires)
    VALUES(?,1,unixepoch()+?)
    ON CONFLICT(email) DO UPDATE SET
      attempts=CASE WHEN expires<=unixepoch() THEN 1 ELSE attempts+1 END,
      expires=CASE WHEN expires<=unixepoch() THEN excluded.expires ELSE expires END
    WHERE expires<=unixepoch() OR attempts<?
    RETURNING attempts`,email,OTP_WINDOW,OTP_LIMIT);
  if (!budget) {
    const row = await first("SELECT expires-unixepoch() AS remaining FROM otp_budget WHERE email=?",email);
    throw new OtpLimited(Math.max(1,row?.remaining ?? 1));
  }
}

async function route(req,env) {
  const db=env.DB;
  const {pathname:p,origin,protocol} = new URL(req.url);
  check(protocol==="https:" && (!req.headers.has("Origin") || req.headers.get("Origin")===origin),403);
  const now = Math.floor(Date.now()/1000);
  const sql = (statement,...args) => db.prepare(statement).bind(...args);
  const first = (...args) => sql(...args).first();
  const list = async (...args) => (await sql(...args).all()).results;
  const post = req.method==="POST", get = req.method==="GET";
  const audit = (email,action) => sql("INSERT INTO audit VALUES(?,?,?,NULL)",email,now,action);
  let raw="", b={};
  if (post && req.body) {
    check(Number(req.headers.get("Content-Length") || 0)<=8192,413);
    const reader = req.body.getReader();
    const decoder = new TextDecoder("utf-8",{fatal:true});
    let length=0;
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      length+=value.length;
      check(length<=8192,413);
      raw+=decoder.decode(value,{stream:true});
    }
    raw+=decoder.decode();
    try { b=JSON.parse(raw || "{}"); } catch { throw 400; }
    check(b && typeof b==="object");
  }
  if (post && p==="/api/login") {
    const email = field(b.email,150).trim().toLowerCase();
    const owner = await first("SELECT * FROM owner WHERE email=? AND verifier=?",email,await hash(field(b.password)));
    check(owner,401);
    await reserveOtpAttempt(first,email);
    let step = Math.floor(now/30);
    if (await otp(owner.factor,step)!==b.otp) step--;
    check(await otp(owner.factor,step)===b.otp,401);
    const session = token();
    const result = await sql("UPDATE owner SET step=? WHERE email=? AND step<?",step,email,step).run();
    check(result.meta.changes===1,401);
    await db.batch([sql("DELETE FROM otp_budget WHERE email=?",email),
      sql("DELETE FROM sessions WHERE expires<=?",now),
      sql("INSERT INTO sessions VALUES(?,?,?)",await hash(session),email,now+43200),audit(email,"signed in")]);
    return {token:session,email};
  }
  if (post && (p==="/pair" || p==="/preview")) {
    const code = await hash(field(b.code));
    const row = await first("SELECT email FROM codes WHERE hash=? AND expires>?",code,now);
    check(row,401);
    if (p==="/preview") return {owner:row.email};
    check(row.email===b.owner,401);
    await verify(field(b.key),req.headers.get("X-Signature"),p+"\n"+raw);
    const device = token();
    const paired = await first(`INSERT OR IGNORE INTO phones(id,email,name,pub,pairing)
      SELECT ?,email,?,?,hash FROM codes WHERE hash=? AND email=? AND expires>unixepoch()
      AND NOT EXISTS(SELECT 1 FROM retired_keys WHERE pub=?) RETURNING id`,
      device,field(b.model,128),b.key,code,b.owner,b.key);
    check(paired,409);
    return {device};
  }
  if (post && p==="/fix") {
    const id=field(b.device,64);
    const phone=await first(`SELECT pub,seq,last_hash,
      (SELECT verified FROM trials WHERE candidate=phones.id) verified
      FROM phones WHERE id=? AND pub NOT IN (SELECT pub FROM retired_keys)`,id);
    check(phone,401);
    await verify(phone.pub,req.headers.get("X-Signature"),p+"\n"+raw);
    const digest=await hash(raw);
    if (phone.seq===b.seq && digest===phone.last_hash) return {seq:b.seq};
    check(Number.isSafeInteger(b.seq) && b.seq===phone.seq+1,409);
    for (const [v,min,max] of [[b.lat,-90,90],[b.lon,-180,180],[b.at,1,now+30],[b.accuracy,0,100000],[b.battery??0,0,100]]) {
      check(Number.isFinite(v) && v>=min && v<=max);
    }
    check(["gps","network","fused"].includes(b.source) && ["mobile","Wi-Fi","offline","other"].includes(b.network));
    const {lat,lon,accuracy,network,source,battery,at,seq}=b;
    const body=JSON.stringify({lat,lon,accuracy,network,source,battery,at});
    // Consume stale queued samples without treating them as recovery or blocking the queue.
    const stale=phone.verified!=null && at<=phone.verified;
    const received=Date.now()/1000;
    // A small clock lead should retry later, not terminate the Android queue.
    if (phone.verified!=null) check(at<=received,503);
    const update=await first(`UPDATE phones SET seq=?,last_hash=?,last_seen=coalesce(?,last_seen),received=?,
      latest=CASE WHEN coalesce(fix_at,0)<=? THEN ? ELSE latest END,fix_at=max(coalesce(fix_at,0),?)
      WHERE id=? AND seq=? AND pub NOT IN (SELECT pub FROM retired_keys)
      AND (SELECT verified FROM trials WHERE candidate=phones.id) IS ? RETURNING seq`,
        seq,digest,stale?null:received,stale?null:body,stale?0:at,body,stale?0:at,id,seq-1,phone.verified);
    check(update,409);
    return {seq};
  }
  const auth=req.headers.get("Authorization")||"";
  check(/^Bearer [a-f0-9]{64}$/.test(auth),401);
  const session=await hash(auth.slice(7));
  const user=await first("SELECT email FROM sessions WHERE hash=? AND expires>?",session,now);
  check(user,401);
  const {email}=user;
  if (get && p==="/api/me") return {email};
  if (post && p==="/api/logout") {
    await sql("DELETE FROM sessions WHERE hash=?",session).run();
    return {};
  }
  if (post && p==="/api/revoke") {
    await db.batch([sql("DELETE FROM sessions WHERE email=? AND hash<>?",email,session),
      sql("DELETE FROM codes WHERE email=?",email),audit(email,"other sessions revoked")]);
    return {};
  }
  if (post && p==="/api/enroll-code") {
    const code=token();
    await db.batch([sql("INSERT OR REPLACE INTO codes VALUES(?,?,?)",await hash(code),email,now+600),
      audit(email,"pairing code issued")]);
    return {url:origin,code,expires:now+600};
  }
  if (get && p==="/api/audit") return list("SELECT at,action,device FROM audit WHERE email=? ORDER BY at DESC,rowid DESC LIMIT 30",email);
  if (get && p==="/api/devices") {
    const rows=await list(`SELECT p.id,p.name,p.last_seen,p.fix_at,p.latest,m.binding,m.asset,m.capabilities,
      (SELECT json_group_array(json_object('at',at,'action',action,'status',status,'detail',detail))
       FROM (SELECT * FROM commands WHERE binding=m.binding AND email=p.email ORDER BY at DESC,rowid DESC LIMIT 5)) history
      FROM phones p LEFT JOIN managed m ON m.device=p.id AND m.email=p.email WHERE p.email=?`,email);
    const trials=await list(`SELECT current_device,model,build,scenario,started,baseline,reset_at,method,
      connected,provisioning,verified,first_fix,uploaded,first_fix-baseline AS gap,
      candidate IS NOT NULL AS ready FROM trials JOIN phones ON current_device=phones.id
      WHERE email=? ORDER BY started DESC,trials.rowid DESC`,email);
    return rows.map(({latest,binding,asset,capabilities:allowed,history,...d})=>{
      const recovery=trials.filter(t=>t.current_device===d.id);
      const waiting=recovery.length>0 && !recovery[0].first_fix;
      return {...d,...JSON.parse(latest),recovery,live:!waiting && !!d.fix_at && now-d.fix_at<=90,
        management:binding ? {binding,asset,actions:waiting && !recovery[0].verified ? [] : capabilities(env,{capabilities:allowed}),history:JSON.parse(history)} : undefined};
    });
  }
  const recovery=p.match(/^\/api\/devices\/([0-9a-f]{64})\/verify-recovery$/);
  if (post && recovery) {
    const row=await first(`SELECT m.serial,m.asset,m.binding,t.remote,t.registered,t.candidate
      FROM managed m JOIN trials t ON m.binding=t.binding
      WHERE m.email=? AND m.device=? AND t.original=m.device AND t.verified IS NULL`,email,recovery[1]);
    check(row,404);
    check(row.binding===b.binding && row.candidate && row.remote && row.registered,409);
    check(await verifyAssignment(env,row),412);
    const result=await first(`UPDATE trials SET verified=?
      WHERE binding=? AND candidate=? AND remote=? AND registered=? AND verified IS NULL
      AND typeof(reset_at)='integer' AND typeof(connected)='integer' AND typeof(provisioning)='integer'
      AND started<=reset_at AND reset_at<=connected AND connected<=provisioning AND provisioning<=unixepoch()
      AND (scenario<>'delayed' OR connected>reset_at)
      AND length(trim(method))>0 AND length(trim(evidence))>0
      AND CAST(registered AS INTEGER) BETWEEN provisioning*1000 AND (unixepoch()+1)*1000
      AND EXISTS(SELECT 1 FROM managed m WHERE m.binding=trials.binding AND m.email=?
        AND m.device=original AND m.serial=? AND m.asset=? AND CAST(m.registered AS INTEGER)<CAST(trials.registered AS INTEGER))
      AND EXISTS(SELECT 1 FROM phones p JOIN audit a ON a.device=p.id
        WHERE p.id=candidate AND p.email=? AND p.seq=0 AND a.action='paired'
        AND a.at>=provisioning AND a.at>=CAST(trials.registered AS INTEGER)/1000
        AND p.pub NOT IN (SELECT pub FROM retired_keys))
      AND NOT EXISTS(SELECT 1 FROM managed WHERE device=candidate OR (remote=trials.remote AND binding<>trials.binding))
      AND EXISTS(SELECT 1 FROM sessions WHERE hash=? AND email=? AND expires>unixepoch())
      RETURNING verified`,Date.now()/1000,row.binding,row.candidate,row.remote,row.registered,email,row.serial,row.asset,email,session,email);
    check(result,409);
    return result;
  }
  const command=p.match(/^\/api\/devices\/([0-9a-f]{64})\/commands$/);
  if (post && command) {
    const row=await first("SELECT * FROM managed WHERE device=? AND email=?",command[1],email);
    check(row,404);
    check(b.binding===row.binding,409);
    check(capabilities(env,row).includes(b.action),403);
    if (b.action==="erase") {
      check(b.confirm==="ERASE "+row.asset);
      const owner=await first("SELECT factor FROM owner WHERE email=? AND verifier=?",email,await hash(field(b.password)));
      check(owner,403);
      await reserveOtpAttempt(first,email);
      const step=Math.floor(now/30);
      check(await otp(owner.factor,step)===b.otp,403);
      check(await first("UPDATE owner SET step=? WHERE email=? AND step<? RETURNING step",step,email,step),403);
    }
    return dispatch(env,first,row,b.action,session);
  }
  const match=p.match(/^\/api\/devices\/([0-9a-f]{64})(\/history)?$/);
  if (match && get && match[2]) {
    check(await first("SELECT id FROM phones WHERE id=? AND email=?",match[1],email),404);
    return (await list("SELECT body FROM fixes WHERE device=? ORDER BY seq DESC LIMIT 50",match[1])).map(r=>JSON.parse(r.body));
  }
  if (match && !match[2] && req.method==="DELETE") {
    check(await first("SELECT id FROM phones WHERE email=? AND id=?",email,match[1]),404);
    check(await first(`DELETE FROM phones WHERE email=? AND id=? AND NOT EXISTS
      (SELECT 1 FROM commands WHERE device=? AND status NOT IN ('confirmed','failed')) RETURNING id`,email,match[1],match[1]),409);
    return {};
  }
  throw 404;
}

export default {
  async fetch(req,env) {
    const headers={"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"};
    try { return Response.json(await route(req,env),{headers}); }
    catch (e) {
      if (e instanceof OtpLimited) {
        headers["Retry-After"]=String(e.seconds);
        return Response.json({error:"Too many attempts. Try again in "+Math.ceil(e.seconds/60)+" min with a fresh code."},
          {status:429,headers});
      }
      const status=Number.isInteger(e)?e:500;
      return Response.json({error:status===401?"Sign in again with a fresh code":"Request failed ("+status+")"},{status,headers});
    }
  }
};
