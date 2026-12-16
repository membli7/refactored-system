import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import {runInNewContext} from "node:vm";
import worker,{hash,otp} from "./worker.mjs";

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
  for (const status of ["pending","confirmed","failed","uncertain"]) {
    const card=element("section");
    const management={asset:"LAB7",actions:["lock"],history:[{action:"lock",status,detail:"Checked",at:1}]};
    const busy=context.managedControls(card,{management});
    assert.equal(busy,["pending","uncertain"].includes(status));
    assert.deepEqual(card.children.filter(c=>c.tag==="button").map(c=>c.textContent),busy?[]:["Lock"]);
    assert.ok(card.children.at(-1).textContent.includes(status));
  }
});
