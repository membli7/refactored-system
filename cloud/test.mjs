import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import {runInNewContext} from "node:vm";
import worker,{hash,otp} from "./worker.mjs";

function loginFixture(db) {
  return {
    prepare(s) { return {bind(...args) {
      const q=db.prepare(s);
      return {first:()=>q.get(...args),run:()=>({meta:q.run(...args)})};
    }}; },
    batch:queries=>queries.map(q=>q.run())
  };
}

test("Owner OTP budget survives concurrent requests and resets after expiry or success",async t=>{
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  const schema=readFileSync(new URL("./schema.sql",import.meta.url),"utf8");
  db.exec(schema);
  const password=crypto.randomUUID(), factor=Buffer.from(crypto.getRandomValues(new Uint8Array(20))).toString("base64");
  const email="owner@example.com", other="other@example.com";
  for (const id of [email,other]) {
    db.prepare("INSERT INTO owner(email,verifier,factor) VALUES(?,?,?)").run(id,await hash(password),factor);
  }
  const step=Math.floor(Date.now()/30000), valid=await otp(factor,step);
  const codes=[valid,await otp(factor,step-1),await otp(factor,step+1)];
  const wrong=["000000","000001","000002","000003"].find(code=>!codes.includes(code));
  const login=(overrides={})=>worker.fetch(new Request("https://test.example/api/login",{
    method:"POST",body:JSON.stringify({email,password,otp:wrong,...overrides})
  }),{DB:loginFixture(db)});
  const budget=()=>db.prepare("SELECT * FROM otp_budget WHERE email=?").get(email);
  assert.equal((await login({password:"wrong"})).status,401);
  assert.equal(budget(),undefined);
  const results=await Promise.all(Array.from({length:10},(_,i)=>login({email:i%2?email:" OWNER@EXAMPLE.COM "})));
  assert.deepEqual(results.map(r=>r.status).sort(),[401,401,401,401,401,429,429,429,429,429]);
  const saved=budget();
  assert.equal(saved.attempts,5);
  db.exec(schema);
  const blocked=await login({otp:valid});
  assert.equal(blocked.status,429);
  const retry=Number(blocked.headers.get("Retry-After"));
  assert.ok(retry>0 && retry<=900);
  assert.deepEqual(budget(),saved);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sessions").get().n,0);
  assert.equal((await login({email:other,otp:valid})).status,200);
  db.prepare("UPDATE otp_budget SET expires=unixepoch() WHERE email=?").run(email);
  assert.equal((await login()).status,401);
  assert.equal(budget().attempts,1);
  assert.equal((await login({otp:valid})).status,200);
  assert.equal(budget(),undefined);
  assert.equal((await login({otp:valid})).status,401);
  assert.equal(budget().attempts,1);
  db.exec("DROP TABLE otp_budget");
  assert.equal((await login({otp:valid})).status,500);
});

test("Owner pairing, signed outage replay, access boundaries and deletion",async()=>{
  const db=new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("./schema.sql",import.meta.url),"utf8"));
  const DB={
    prepare(s){ return {bind(...args) {
      const q=db.prepare(s);
      return {first:()=>q.get(...args),run:()=>({meta:q.run(...args)}),all:()=>({results:q.all(...args)})};
    }}; },
    batch:queries=>queries.map(q=>q.run())
  };
  let session="";
  const keys=await crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},false,["sign","verify"]);
  const b64=v=>Buffer.from(v).toString("base64");
  const request=async(path,data,status=200,sign=false,method=data?"POST":"GET")=>{
    const body=JSON.stringify(data);
    const headers={Authorization:"Bearer "+session};
    if(sign) headers["X-Signature"]=b64(await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},keys.privateKey,new TextEncoder().encode(path+"\n"+body)));
    const res=await worker.fetch(new Request("https://test.example"+path,{headers,method,body}),{DB});
    assert.equal(res.status,status,path);
    return res.json();
  };
  const email="owner@example.com",password=crypto.randomUUID(),factor=b64(crypto.getRandomValues(new Uint8Array(20)));
  db.prepare("INSERT INTO owner(email,verifier,factor) VALUES(?,?,?)").run(email,await hash(password),factor);
  const login={email,password,otp:await otp(factor,Math.floor(Date.now()/30000))};
  await request("/api/login",{...login,password:"wrong"},401);
  session=(await request("/api/login",login)).token;
  await request("/api/login",login,401);
  const first=await request("/api/enroll-code",{});
  const {code}=await request("/api/enroll-code",{});
  await request("/preview",{code:first.code},401);
  const {owner}=await request("/preview",{code});
  const pair={code,owner,model:"Test",key:b64(await crypto.subtle.exportKey("spki",keys.publicKey))};
  await request("/pair",pair,403);
  const {device}=await request("/pair",pair,200,true);
  await request("/pair",pair,401,true);
  const fix={device,seq:1,at:Date.now()/1000-600,lat:1,lon:2,accuracy:9,battery:88,source:"gps",network:"mobile"};
  await request("/fix",fix,403);
  await request("/fix",{...fix,lat:99},400,true);
  await request("/fix",{...fix,seq:2},409,true);
  await request("/fix",fix,200,true);
  await request("/fix",fix,200,true);
  assert.equal((await request("/api/devices"))[0].live,false);
  await request("/fix",{...fix,at:Date.now()/1000,seq:2},200,true);
  assert.equal((await request("/api/devices"))[0].live,true);
  const path="/api/devices/"+device;
  assert.equal((await request(path+"/history")).length,2);
  const saved=session;
  session="a".repeat(64);
  db.prepare("INSERT INTO owner(email,verifier,factor) VALUES('other','x','x')").run();
  db.prepare("INSERT INTO sessions VALUES(?,'other',unixepoch()+30)").run(await hash(session));
  assert.deepEqual(await request("/api/devices"),[]);
  await request(path+"/history",undefined,404);
  await request(path,undefined,404,false,"DELETE");
  session=saved;
  await request(path,undefined,200,false,"DELETE");
  assert.equal(db.prepare("SELECT count(*) n FROM fixes").get().n,0);
  await request("/fix",fix,401,true);
  await request("/api/logout",{});
  await request("/api/me",undefined,401);
  db.close();
});

test("Managed recovery requires verified assignment, preserves pending outcomes and audits transitions",async t=>{
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  const schema=readFileSync(new URL("./schema.sql",import.meta.url),"utf8");
  db.exec(schema);
  db.exec(schema);
  const env={DB:{prepare(s){return {bind(...values){
    const q=db.prepare(s);
    return {first:()=>q.get(...values),all:()=>({results:q.all(...values)})};
  }}}}};
  const id="d".repeat(64),path="/api/devices/"+id;
  const password=crypto.randomUUID(), factor=btoa("test authenticator");
  const owner="a".repeat(64),other="b".repeat(64);
  for(const email of [owner,other]){
    db.prepare("INSERT INTO owner(email,verifier,factor) VALUES(?,?,?)").run(email,await hash(password),factor);
    db.prepare("INSERT INTO sessions VALUES(?,?,unixepoch()+60)").run(await hash(email),email);
  }
  db.prepare("INSERT INTO phones(id,email,name,pub,pairing) VALUES(?,?,'Test','pub','code')").run(id,owner);
  const api=async(url,data,status=200,session=owner,method=data?"POST":"GET")=>{
    const res=await worker.fetch(new Request("https://test.example"+url,{
      method,headers:{Authorization:"Bearer "+session},body:JSON.stringify(data)
    }),env);
    assert.equal(res.status,status,url+" "+JSON.stringify(data?.action));
    return res.json();
  };
  const list=async()=> (await api("/api/devices"))[0].management;
  assert.equal(await list(),undefined);
  const bind=db.prepare("INSERT INTO managed(device,email,asset,remote,serial,registered,capabilities) VALUES(?,?,'LAB7','9007199254741001','ABC','123',?)");
  const actions=JSON.stringify(["ring","lock","lost","recover","erase"]);
  assert.throws(()=>bind.run(id,other,actions),/Owner mismatch/);
  bind.run(id,owner,actions);
  const {binding,actions:disabled}=await list();
  assert.deepEqual(disabled,[]);
  const send=(action,status,extra={},session)=>api(path+"/commands",{action,binding,...extra},status,session);
  await send("lock",403);
  Object.assign(env,{MDM_ENABLED:"true",MDM_REGION:"com",MDM_TOKEN:"fake"});
  assert.deepEqual((await list()).actions,JSON.parse(actions));
  const device={asset_tag:"LAB7",serial_number:"ABC",registered_time:"123",owned_by:"1",managed_status:2,os:{platform_type:"android"}};
  const calls=[];
  let result=202;
  t.mock.method(globalThis,"fetch",async(url,options)=>{
    assert.equal(options.redirect,"error");
    assert.equal(options.headers.Authorization,"Zoho-oauthtoken fake");
    const base="https://mdm.manageengine.com/api/v1/mdm/devices/9007199254741001";
    if(options.method!=="POST"){
      assert.equal(url,base);
      return Response.json(device);
    }
    calls.push(url.slice(base.length));
    if(!result) throw Error("timeout");
    return new Response(null,{status:result});
  });
  await send("ring",404,{},other);
  await send("lock",409,{binding:"old"});
  await send("unknown",403);
  assert.equal(globalThis.fetch.mock.callCount(),0);
  for(const [k,v] of Object.entries({owned_by:"2",serial_number:"wrong",registered_time:"999",managed_status:4,os:{platform_type:"ios"}})){
    const old=device[k];
    device[k]=v;
    assert.equal((await send("lock")).status,"failed");
    device[k]=old;
  }
  assert.deepEqual(calls,[]);
  const resolve=db.prepare("UPDATE commands SET status=?,detail='Checked by admin' WHERE id=?");
  for(const [action,endpoint] of Object.entries({ring:"remote_alarm",lock:"lock",lost:"enable_lost_mode",recover:"disable_lost_mode"})){
    const pending=await send(action);
    assert.equal(pending.status,"pending");
    assert.equal(calls.at(-1),"/actions/"+endpoint);
    assert.equal((await list()).history[0].status,"pending");
    await send(action,409);
    await api(path,undefined,409,owner,"DELETE");
    resolve.run("confirmed",pending.id);
    assert.equal((await list()).history[0].status,"confirmed");
  }
  result=403;
  assert.equal((await send("ring")).status,"failed");
  result=0;
  const uncertain=await send("ring");
  assert.equal(uncertain.status,"uncertain");
  await send("lock",409);
  resolve.run("failed",uncertain.id);
  const proof={password,confirm:"ERASE LAB7",otp:await otp(factor,Math.floor(Date.now()/30000))};
  await send("erase",400,{...proof,confirm:"ERASE"});
  await send("erase",403,{...proof,password:"wrong"});
  const readBudget=()=>db.prepare("SELECT attempts,expires FROM otp_budget WHERE email=?").get(owner);
  assert.equal(readBudget(),undefined);
  const before=globalThis.fetch.mock.callCount();
  // Both routes share one allowance. Invalid keys above must not consume it.
  const invalid={...proof,otp:"invalid"};
  await api("/api/login",{email:owner,...invalid},401);
  await Promise.all(Array.from({length:4},()=>send("erase",403,invalid)));
  const exhausted=readBudget();
  assert.equal(exhausted.attempts,5);
  const blocked=await worker.fetch(new Request("https://test.example"+path+"/commands",{
    method:"POST",headers:{Authorization:"Bearer "+owner},
    body:JSON.stringify({action:"erase",binding,...proof})
  }),env);
  assert.equal(blocked.status,429);
  const delay=Number(blocked.headers.get("Retry-After"));
  assert.ok(delay>0 && delay<=900);
  await api("/api/login",{email:owner,...proof},429);
  assert.deepEqual(readBudget(),exhausted);
  assert.equal(globalThis.fetch.mock.callCount(),before);
  assert.equal(db.prepare("SELECT step FROM owner WHERE email=?").get(owner).step,-1);
  db.prepare("UPDATE otp_budget SET expires=unixepoch() WHERE email=?").run(owner);
  proof.otp=await otp(factor,Math.floor(Date.now()/30000));
  const review=await send("erase",200,proof);
  assert.equal(review.status,"review");
  resolve.run("failed",review.id);
  await send("erase",403,proof);
  assert.equal(calls.length,6);
  assert.deepEqual(await api("/api/audit",undefined,200,other),[]);
  await api(path,undefined,200,owner,"DELETE");
  assert.equal(db.prepare("SELECT count(*) n FROM managed").get().n,0);
  assert.ok((await api("/api/audit")).some(r=>r.action.includes("recover confirmed")));
});

test("Console limits controls to enabled actions and shows pending and final results",()=>{
  function element(tag) {
    return {tag,children:[],append(child){this.children.push(child);}};
  }
  const context={
    document:{createElement:element,getElementById:()=>element("div")},
    sessionStorage:{getItem:()=>null},setInterval:()=>{}
  };
  runInNewContext(readFileSync(new URL("../dashboard/private.js",import.meta.url),"utf8"),context);
  const card=element("section");
  context.showRecovery(card,{management:{},recovery:[
    {scenario:"delayed",baseline:1,started:2,ready:true},
    {scenario:"connected",baseline:1,first_fix:12,uploaded:20,gap:11}
  ]});
  assert.equal(card.children[0].children.at(-1).textContent,"Verify re-enrolment");
  assert.match(card.children[1].children[0].textContent,/11.0 s/);
  assert.match(card.children[1].children.at(-2).textContent,/19.0 s/);
  assert.match(card.children[1].children.at(-1).textContent,/8.0 s/);
  assert.match(card.children.at(-1).textContent,/Download reset timelines/);
  for (const status of ["pending","confirmed","failed","uncertain"]) {
    const card=element("section");
    const management={asset:"LAB7",actions:["lock"],history:[{action:"lock",status,detail:"Checked",at:1}]};
    const busy=context.managedControls(card,{management});
    assert.equal(busy,["pending","uncertain"].includes(status));
    assert.deepEqual(card.children.filter(c=>c.tag==="button").map(c=>c.textContent),busy?[]:["Lock"]);
    assert.ok(card.children.at(-1).textContent.includes(status));
  }
});

test("Timeline download separates incomplete trials, capture and delivery without private fields",async()=>{
  let file,download,revoked;
  function element() {
    return {children:[],append(child){this.children.push(child);},click(){download=this.download;}};
  }
  const context={
    document:{createElement:element,getElementById:element},
    sessionStorage:{getItem:()=>null},setInterval:()=>{},setTimeout:fn=>fn(),Blob,
    URL:{createObjectURL(blob){file=blob;return "blob:test";},revokeObjectURL(url){revoked=url;}}
  };
  runInNewContext(readFileSync(new URL("../dashboard/private.js",import.meta.url),"utf8"),context);
  const card=element();
  context.showRecovery(card,{recovery:[
    {scenario:"delayed",baseline:1,verified:100,reset_at:5,connected:95,current_device:"private-id"},
    {scenario:"connected",baseline:1.125,first_fix:12.25,uploaded:20,gap:11.125,lat:5,lon:6,evidence:"private-note"}
  ]});
  await card.children.at(-1).onclick();
  assert.match(download,/^reset-trials-.*\.json$/);
  assert.equal(revoked,"blob:test");
  const raw=await file.text();
  assert.doesNotMatch(raw,/private|"lat"|"lon"|current_device|evidence/);
  const [waiting,complete]=JSON.parse(raw).trials;
  assert.equal(waiting.status,"awaiting_fix");
  assert.equal(waiting.capture_gap_seconds,null);
  assert.equal(waiting.receipt_gap_seconds,null);
  assert.equal(waiting.reset_to_connection_seconds,90);
  assert.equal(complete.first_fix_utc,"1970-01-01T00:00:12.250Z");
  assert.equal(complete.capture_gap_seconds,11.125);
  assert.equal(complete.receipt_gap_seconds,18.875);
  assert.equal(complete.upload_delay_seconds,7.75);
});

test("Connected and delayed reset trials rotate keys, preserve history and measure fresh recovery",async t=>{
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec(readFileSync(new URL("./schema.sql",import.meta.url),"utf8"));
  let now=Math.floor(Date.now()/1000)-3600;
  db.function("unixepoch",()=>now);
  t.mock.method(Date,"now",()=>now*1000);
  const env={MDM_ENABLED:"true",MDM_TOKEN:"test",MDM_REGION:"com",DB:{
    prepare(sql){return {bind(...args){
      const statement=db.prepare(sql);
      return {first:()=>statement.get(...args),all:()=>({results:statement.all(...args)})};
    }};}
  }};
  const provider={os:{platform_type:"android"},managed_status:2,owned_by:"1",serial_number:"TEST",asset_tag:"LAB"};
  t.mock.method(globalThis,"fetch",async(url,options)=>{
    assert.equal(options.method,undefined);
    assert.match(url,/\/devices\/222$/);
    return Response.json(provider);
  });
  const owner="a".repeat(64),other="b".repeat(64);
  for(const email of [owner,other]){
    db.prepare("INSERT INTO owner(email,verifier,factor) VALUES(?,'x','x')").run(email);
    db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(await hash(email),email,now+8000);
  }
  const b64=data=>Buffer.from(data).toString("base64");
  async function call(path,data,status=200,key,session=owner) {
    const body=JSON.stringify(data);
    const headers={Authorization:"Bearer "+session};
    if(key) headers["X-Signature"]=b64(await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},
      key.privateKey,new TextEncoder().encode(path+"\n"+body)));
    const response=await worker.fetch(new Request("https://test.example"+path,
      {headers,method:data?"POST":"GET",body}),env);
    assert.equal(response.status,status,path);
    return response.json();
  }
  async function pair(key,status=200) {
    key??=await crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},false,["sign","verify"]);
    const code=crypto.randomUUID();
    db.prepare("INSERT OR REPLACE INTO codes VALUES(?,?,?)").run(await hash(code),owner,now+60);
    const body={model:"Test phone",owner,code,key:b64(await crypto.subtle.exportKey("spki",key.publicKey))};
    return {...await call("/pair",body,status,key),key};
  }
  const fix=(phone,seq,at,status=200)=>call("/fix",{device:phone.device,seq,at,lat:1,lon:2,
    accuracy:4,source:"gps",network:"mobile"},status,phone.key);
  const list=()=>call("/api/devices");
  let phone=await pair();
  db.prepare("INSERT INTO managed(device,email,asset,remote,serial,registered,capabilities) VALUES(?,?,'LAB','111','TEST','1000','[\"lock\"]')").run(phone.device,owner);
  await fix(phone,1,now);
  for(const delay of [0,600]){
    const old=phone;
    const {binding}=(await list())[0].management;
    const path="/api/devices/"+old.device;
    const verify=(status,session)=>call(path+"/verify-recovery",{binding},status,null,session);
    const start=++now;
    db.prepare("INSERT INTO trials(original,binding,build,scenario) VALUES(?,?,'Android test',?)")
      .run(old.device,binding,delay?"delayed":"connected");
    assert.equal((await list())[0].live,false);
    await fix(old,2,now,401);
    await call(path+"/commands",{binding,action:"lock"},409);
    await verify(409);
    now+=delay+5;
    provider.registered_time=String(now*1000);
    phone=await pair();
    db.prepare(`UPDATE trials SET reset_at=?,method='Settings',connected=?,provisioning=?,
      candidate=?,remote='222',registered=?,evidence='lab record' WHERE original=?`)
      .run(start+1,now-1,now,phone.device,provider.registered_time,old.device);
    await verify(404,other);
    assert.deepEqual(await call("/api/devices",undefined,200,null,other),[]);
    provider.serial_number="wrong";
    await verify(412);
    provider.serial_number="TEST";
    if (!delay) {
      db.prepare("UPDATE trials SET candidate=? WHERE original=?").run(old.device,old.device);
      await verify(409);
      db.prepare("UPDATE trials SET candidate=? WHERE original=?").run(phone.device,old.device);
    } else {
      assert.throws(()=>db.prepare("UPDATE trials SET candidate=? WHERE original=?").run(old.device,old.device),/UNIQUE/);
    }
    db.prepare("UPDATE phones SET email=? WHERE id=?").run(other,phone.device);
    await verify(409);
    db.prepare("UPDATE phones SET email=? WHERE id=?").run(owner,phone.device);
    db.prepare("UPDATE trials SET reset_at=? WHERE original=?").run(start-1,old.device);
    await verify(409);
    db.prepare("UPDATE trials SET reset_at=? WHERE original=?").run(start+1,old.device);
    if (delay) {
      db.prepare("UPDATE trials SET connected=reset_at WHERE original=?").run(old.device);
      await verify(409);
      db.prepare("UPDATE trials SET connected=? WHERE original=?").run(now-1,old.device);
    }
    now++;
    const {verified}=await verify(200);
    await verify(404);
    await fix(old,2,now,401);
    await fix({...phone,key:old.key},1,now,403);
    await pair(old.key,409);
    const [current]=await list();
    assert.equal(current.id,phone.device);
    assert.notEqual(current.management.binding,binding);
    assert.equal(current.management.asset,"LAB");
    assert.equal(current.live,false);
    assert.equal(current.fix_at,current.recovery[0].baseline);
    await fix(phone,1,verified+1,503);
    await fix(phone,1,verified-1);
    assert.equal((await list())[0].recovery[0].gap,null);
    now+=delay ? 180 : 9;
    await fix(phone,2,verified+2);
    await fix(phone,2,verified+2);
    const [received]=await list();
    assert.equal(received.live,!delay);
    assert.equal(received.recovery[0].uploaded,now);
    assert.equal(received.recovery[0].first_fix,verified+2);
    await fix(phone,3,now);
    const [recovered]=await list();
    assert.equal(recovered.live,true);
    assert.equal(recovered.recovery[0].first_fix,verified+2);
    assert.equal(recovered.recovery[0].uploaded,now);
    assert.equal(recovered.recovery[0].gap,verified+2-current.fix_at);
    assert.equal(recovered.recovery.length,delay?2:1);
    assert.equal((await call("/api/devices/"+phone.device+"/history")).length,delay?5:3);
  }
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  db.prepare("DELETE FROM phones WHERE id=?").run(phone.device);
  assert.equal(db.prepare("SELECT count(*) n FROM trials").get().n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM fixes").get().n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM retired_keys").get().n,2);
});
