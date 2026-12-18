"use strict";
const $ = id => document.getElementById(id);
document.querySelectorAll(".logo").forEach(x => x.append($("logo").content.cloneNode(true)));
try { localStorage.removeItem("aegis"); } catch {} // Retire persisted simulator sessions.
let token, selected, registering = false, version = 0, timer;
const escapeText = x => String(x ?? "").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
const label = s => s.replaceAll("_"," ").toLowerCase().replace(/^./, c => c.toUpperCase());
const clock = t => new Date(t*1000).toLocaleTimeString([], {hour12:false});
const age = t => !t ? "Never" : Math.max(0,Math.floor(Date.now()/1000-t))+"s ago";
function toast(msg){
  clearTimeout(timer);
  $("toast").textContent = msg;
  $("toast").hidden = false;
  timer = setTimeout(()=> $("toast").hidden = true, 3200);
}
async function api(path, body){
  const res = await fetch("api/"+path, {
    redirect:"error", mode:"same-origin",
    method:body ? "POST":"GET",
    headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},
    body:JSON.stringify(body)
  });
  const data = await res.json();
  if(!res.ok){
    if(res.status===401 && token) signOut();
    throw Error(data.error);
  }
  return data;
}
function mode(register){
  registering = register;
  $("register").classList.toggle("selected",register);
  $("login").classList.toggle("selected",!register);
  $("welcome").textContent = register ? "Create account":"Welcome back";
  $("submit").textContent = register ? "Create account":"Sign in";
  $("password").autocomplete = register ? "new-password":"current-password";
  $("error").textContent = "";
}
$("register").onclick = ()=> mode(true);
$("login").onclick = ()=> mode(false);
$("demo").onclick = ()=>{
  mode(false);
  $("email").value="demo@aegis.os";
  $("password").value="demo1234";
  $("account").requestSubmit();
};
$("account").onsubmit = async e=>{
  e.preventDefault();
  try{
    const result = await api(registering?"register":"login",{email:$("email").value,password:$("password").value});
    token = result.token;
    $("account").reset();
    await enter();
  }catch(err){ $("error").textContent=err.message; }
};
function signOut(){
  token = selected = null;
  version++;
  $("console").hidden = true;
  $("auth").hidden = false;
  $("confirm").close();
  ["devices","events","locations","detail"].forEach(id=>$(id).replaceChildren());
  clearMap();
  mode(false);
}
$("logout").onclick = ()=>{api("logout",{}).catch(()=>{});signOut();};
async function enter(){
  $("owner").textContent=(await api("me")).email;
  $("auth").hidden=true;
  $("console").hidden=false;
  refresh();
}
const tag = (text,cls="")=>'<span class="tag '+cls+'">'+escapeText(text)+'</span>';
function deviceButton(d){
  const btn=document.createElement("button");
  btn.className="device"+(d.id===selected?" selected":"");
  const state=d.state==="frp_locked"?tag("FRP locked","warn"):d.state==="locked"?tag("Locked","warn"):
    d._online?tag("Live","good"):tag("Offline");
  btn.innerHTML='<div class="line"><span><i class="dot '+(d._online?"online":"")+'"></i>'+
    escapeText(d.name)+'</span><span>'+Math.round(d.battery)+'%</span></div><div class="tags">'+
    state+(d.stolen?tag("Stolen","red"):"")+'<span class="muted">'+age(d.last_seen)+' · '+d.wipe_count+
    (d.wipe_count===1?' wipe':' wipes')+' survived</span></div>';
  btn.onclick=()=>{selected=d.id; clearMap(); refresh();};
  return btn;
}
function row(title,style,at,text){
  return '<div class="row"><div class="line">'+tag(title,style)+'<time>'+clock(at)+'</time></div><p>'+escapeText(text)+'</p></div>';
}
function eventStyle(kind){
  if(/STOLEN|TAMPER/.test(kind))return "red";
  if(/WIPE|FRP/.test(kind))return "warn";
  if(/BLE/.test(kind))return "blue";
  if(/SIM|FOUND|ENROLLED/.test(kind))return "good";
  return "";
}
const coords = p=>p.lat.toFixed(5)+", "+p.lon.toFixed(5)+" ±"+Math.round(p.accuracy)+" m";
let current;
async function refresh(){
  if(!token || $("console").hidden)return;
  const v=++version;
  try{
    const list=await api("devices");
    if(v!==version)return;
    const d=list.find(x=>x.id===selected)||list[0];
    selected=d?.id;
    current=d;
    $("total").textContent=list.length;
    $("devices").replaceChildren(...list.map(deviceButton));
    document.querySelectorAll(".bound").forEach(x=>x.hidden=!d);
    $("empty").hidden=!!d;
    $("sync").textContent="● Updated "+clock(Date.now()/1000);
    if(!d)return;
    $("detail").innerHTML='<h3>'+escapeText(d.model)+(d.alarm?tag("Alarm on","red"):"")+'</h3><p class="muted">'+
      escapeText(d.hardware_id)+' · FW '+escapeText(d.firmware_version)+'</p><div class="line">Battery · '+
      escapeText(d.network)+'<b>'+Math.round(d.battery)+'%</b></div><meter min="0" max="100" value="'+d.battery+'"></meter>';
    const base="devices/"+d.id+"/";
    const [events,points]=await Promise.all([api(base+"events?limit=40"),api(base+"history?limit=80")]);
    if(v!==version)return;
    $("events").innerHTML=events.map(e=>row(e.type,eventStyle(e.type),e.at,e.detail)).join("");
    $("locations").innerHTML=points.slice(0,20).map(p=>row(p.source==="gps"?"GPS":"BLE relay",
      p.source==="gps"?"good":"blue",p.at,coords(p))).join("");
    const ble=d.source==="ble_relay", frp=d.state==="frp_locked";
    $("badge").textContent=[d.stolen?"STOLEN":"",frp?"FRP LOCKED — wiped, still tracking":"",
      ble?"Via BLE crowd-relay":d._online?"Live GPS":"Last known"].filter(Boolean).join(" · ");
    $("badge").className=d.stolen?"red":frp?"warn":ble?"blue":d._online?"good":"";
    $("coords").textContent=points.length?coords(points[0]):"Waiting for a fix";
    draw(points);
  }catch(e){if(v===version)$("sync").textContent="Connection lost · retrying";}
}
async function command(type,id){
  try{
    await api("devices/"+id+"/commands",{type});
    toast(label(type)+" queued");
    refresh();
  }catch(e){toast(e.message);}
}
for(const type of "LOCATE LOCK UNLOCK PLAY_ALARM STOP_ALARM MARK_STOLEN MARK_FOUND GO_OFFLINE COME_ONLINE FACTORY_WIPE".split(" ")){
  const btn=document.createElement("button");
  btn.textContent=label(type);
  if(type==="LOCATE")btn.className="primary";
  if(type==="FACTORY_WIPE")btn.className="danger";
  btn.onclick=()=>{
    if(type!=="FACTORY_WIPE")return command(type,selected);
    const dialog=$("confirm"), id=selected;
    $("target").textContent=current.name+" · "+current.hardware_id;
    dialog.returnValue="";
    dialog.onclose=()=>{if(dialog.returnValue==="wipe" && token)command(type,id);};
    dialog.showModal();
  };
  $("actions").append(btn);
}

let map, trail, marker, circle, last=[], follow=true, failed=false;
function clearMap(){
  map?.remove();
  map=null; last=[]; follow=true;
  $("gridmap").hidden=true;
  $("map").hidden=false;
}
$("center").onclick=()=>{follow=true;draw(last);};
function draw(points){
  last=points;
  if(!points.length)return;
  const fix=points[0], pos=[fix.lat,fix.lon], color=fix.source==="gps"?"#008975":"#3369ce";
  if(!window.L || failed)return grid(points,color);
  $("gridmap").hidden=true;
  $("map").hidden=false;
  if(!map){
    map=L.map("map",{zoomControl:false}).setView(pos,16);
    map.on("dragstart",()=>follow=false);
    L.control.zoom({position:"topright"}).addTo(map);
    const tiles=L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png",{
      maxZoom:19, attribution:'© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    }).addTo(map);
    let errors=0;
    tiles.on("tileerror",()=>{if(++errors>=3){failed=true;draw(last);}});
    trail=L.polyline([],{weight:4}).addTo(map);
    circle=L.circle(pos).addTo(map);
    marker=L.circleMarker(pos,{radius:9,color:"white",weight:3,fillOpacity:1}).addTo(map);
  }
  map.invalidateSize();
  if(follow)map.panTo(pos,{animate:false});
  trail.setLatLngs(points.map(p=>[p.lat,p.lon])).setStyle({color});
  circle.setLatLng(pos).setRadius(fix.accuracy).setStyle({color,weight:1});
  marker.setLatLng(pos).setStyle({fillColor:color});
}
function grid(points,color){
  $("map").hidden=true;
  const c=$("gridmap");
  c.hidden=false;
  const w=c.width=c.clientWidth,h=c.height=c.clientHeight,g=c.getContext("2d"),p=points[0];
  const x=q=>q.lon*111320*Math.cos(p.lat*Math.PI/180), y=q=>q.lat*111320;
  g.translate(w/2,h/2);
  g.strokeStyle="#c4d9d6";
  g.beginPath();
  for(let i=-Math.ceil(Math.max(w,h)/100)-1;i<=Math.ceil(Math.max(w,h)/100)+1;i++){
    let a=50*i-x(p)%50,b=50*i+y(p)%50;
    g.moveTo(a,-h);g.lineTo(a,h);g.moveTo(-w,b);g.lineTo(w,b);
  }
  g.stroke();g.fillStyle="#476c69";g.font="12px monospace";
  g.fillText("LOCAL GRID  /  50 m per square  /  N ↑",12-w/2,h/2-10);
  g.strokeStyle=color;g.lineWidth=3;g.beginPath();
  points.forEach(q=>g.lineTo(x(q)-x(p),y(p)-y(q)));g.stroke();
  g.fillStyle=color+"26";g.beginPath();g.arc(0,0,p.accuracy,0,7);g.fill();
  g.fillStyle=color;g.strokeStyle="white";g.beginPath();g.arc(0,0,9,0,7);g.fill();g.stroke();
}
setInterval(refresh,2000);
