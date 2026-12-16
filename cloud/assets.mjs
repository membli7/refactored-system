import {mkdirSync,copyFileSync,writeFileSync,readFileSync} from "node:fs";
mkdirSync("public",{recursive:true});
copyFileSync("node_modules/qrcode-generator/qrcode.js","public/qr.js");
copyFileSync("../dashboard/private.css","public/private.css");
const html=readFileSync("../dashboard/private.html","utf8")
  .replace('<script defer','<script defer src="/qr.js"></script><script defer')
  .replace('Password<input','Owner key<input')
  .replace('Scan in Chrome or open','Open AegisOS on your phone and scan this QR. Confirm the address matches')
  .replace(' on Android and enter this code.', '.')
  .replace('<h2 id="code">','<h2 hidden id="code">');
writeFileSync("public/index.html",html);
writeFileSync("public/_headers",`
/*
  Cache-Control: no-store
  Content-Security-Policy: default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
`);
copyFileSync("../dashboard/private.js","public/private.js");
