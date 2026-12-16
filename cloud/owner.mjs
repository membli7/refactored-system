import {randomBytes} from "node:crypto";
import {mkdirSync,writeFileSync} from "node:fs";
import {hash,otp} from "./worker.mjs";
const dir = new URL("../.private/",import.meta.url);
mkdirSync(dir,{recursive:true, mode:0o700});
const file = name=>new URL(name,dir);
const base32="ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function encode(bytes) {
  const bits=[...bytes].map(b=>b.toString(2).padStart(8,"0")).join("");
  return bits.match(/.{5}/g).map(s=>base32[parseInt(s,2)]).join("");
}
const action=process.argv[2];
if (action==="create") {
  if (process.stdout.isTTY) throw Error("Use the Windows provisioning command");
  const owner={email:"owner-"+randomBytes(5).toString("hex")+"@aegis.invalid",
    password:randomBytes(32).toString("base64url"),factor:randomBytes(20).toString("base64")};
  process.stdout.write(JSON.stringify(owner));
} else {
  let input="";
  for await (const chunk of process.stdin) input+=chunk;
  const {email,password,factor}=JSON.parse(input);
  if(!/^owner-[0-9a-f]{10}@aegis\.invalid$/.test(email)||!/^[A-Za-z0-9+/]{27}=$/.test(factor)) throw Error("Invalid owner");
  if (action==="setup") {
    writeFileSync(file("provision.sql"),"INSERT OR IGNORE INTO owner(email,verifier,factor) VALUES('"+email+"','"+await hash(password)+"','"+factor+"');",{mode:0o600});
  } else if (action==="show") {
    console.log("AegisOS private owner ID  "+email+"\nOwner key  "+password+
      "\nAuthenticator setup key  "+encode(Buffer.from(factor,"base64"))+
      "\n\nAdd the setup key to a separate authenticator (time based, SHA1, 6 digits, 30 seconds)."+
      "\nSave the owner ID and owner key privately. Do not share these values.");
  } else if (action==="verify" || action==="smoke") {
    const origin=process.argv[3];
    if(!/^https:\/\/aegisos-phase1\.[a-z0-9-]+\.workers\.dev$/.test(origin)) throw Error("Unexpected origin");
    const login=await fetch(origin+"/api/login",{method:"POST",redirect:"error",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({email,password,otp:await otp(factor,Math.floor(Date.now()/30000))})});
    if(!login.ok) throw Error("Sign-in failed "+login.status);
    const {token}=await login.json();
    const headers={Authorization:"Bearer "+token};
    try {
      const me=await fetch(origin+"/api/me",{headers,redirect:"error"});
      if(!me.ok || (await me.json()).email!==email) throw Error("Account mismatch");
      if(action==="smoke") await (await import("./smoke.mjs")).smoke(origin,token);
    } finally {
      if(!(await fetch(origin+"/api/logout",{method:"POST",headers,redirect:"error"})).ok) throw Error("Logout failed");
    }
    console.log("Owner login and logout verified");
  } else throw Error("Unknown action");
}
