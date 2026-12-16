import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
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
