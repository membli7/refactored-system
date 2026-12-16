// Run only against the owner's own deployment before issuing a real pairing code.
import assert from "node:assert/strict";
export async function smoke(origin,token) {
  const keys=await crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},false,["sign","verify"]);
  const b64=data=>Buffer.from(data).toString("base64");
  async function call(path,data,method="POST",status=200) {
    const body=JSON.stringify(data);
    const headers={"Content-Type":"application/json"};
    if (path.startsWith("/api/")) headers.Authorization="Bearer "+token;
    if (path==="/pair" || path==="/fix")
      headers["X-Signature"]=b64(await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},keys.privateKey,
        new TextEncoder().encode(path+"\n"+body)));
    const result=await fetch(origin+path,{body,headers,method,redirect:"error"});
    if(result.status!==status) throw Error("Unexpected "+result.status+" at "+path.split("/").slice(0,3).join("/"));
    return result.json();
  }
  const {code}=await call("/api/enroll-code",{});
  const {owner}=await call("/preview",{code});
  const key=b64(await crypto.subtle.exportKey("spki",keys.publicKey));
  const {device}=await call("/pair",{code,owner,key,model:"Temporary synthetic test"});
  const path="/api/devices/"+device;
  const fix={device,at:Date.now()/1000-300,seq:1,lat:0,lon:0,accuracy:20,source:"gps",battery:70,network:"mobile"};
  try {
    await call("/preview",{code},"POST",401);
    await call("/fix",fix);
    await call("/fix",fix);
    const live=async()=> (await call("/api/devices",undefined,"GET")).find(d=>d.id===device)?.live;
    assert.equal(await live(),false);
    await call("/fix",{...fix,seq:2,at:Date.now()/1000});
    assert.equal(await live(),true);
    assert.equal((await call(path+"/history",undefined,"GET")).length,2);
  } finally {
    await call(path,undefined,"DELETE");
  }
  await call("/fix",fix,"POST",401);
  console.log("Live pairing, replay, stale and recent timestamps, history, unlink and revocation passed");
}
