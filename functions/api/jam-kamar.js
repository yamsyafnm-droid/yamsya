const reply=(data,status=200)=>Response.json(data,{status,headers:{"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
const allowed=new Set(["exhaust_auto","exhaust_manual","exhaust_on","exhaust_off","fan_auto","fan_manual","fan_on","fan_off","stop"]);
function validCommand(c){return c&&typeof c.action==="string"&&(allowed.has(c.action)||(["on","off"].includes(c.action)&&[2,3].includes(c.relay)));}
function validState(s){return s&&typeof s.time==="string"&&/^\d\d:\d\d:\d\d$/.test(s.time)&&Number.isFinite(s.rssi)&&Array.isArray(s.relays)&&s.relays.length===4&&s.relays.every(v=>typeof v==="boolean")&&["auto","manual"].includes(s.exhaust_mode)&&["auto","manual"].includes(s.fan_mode)&&Number.isInteger(s.exhaust_remaining)&&s.exhaust_remaining>=0&&s.exhaust_remaining<=10800&&Number.isInteger(s.fan_remaining)&&s.fan_remaining>=0&&s.fan_remaining<=3600;}
async function verify(req,secret){
 if(typeof secret!=="string"||secret.length<24)return false;
 const t=req.headers.get("Authorization")||"";
 if(!t.startsWith("Bearer ")||t.length>512)return false;
 const enc=new TextEncoder();
 const [a,b]=await Promise.all([crypto.subtle.digest("SHA-256",enc.encode(t.slice(7))),crypto.subtle.digest("SHA-256",enc.encode(secret))]);
 let diff=0;const x=new Uint8Array(a),y=new Uint8Array(b);for(let i=0;i<x.length;i++)diff|=x[i]^y[i];return diff===0;
}
const schema="CREATE TABLE IF NOT EXISTS jam_state (id INTEGER PRIMARY KEY CHECK(id=1), snapshot TEXT, seen INTEGER NOT NULL DEFAULT 0, command TEXT, cmd_id TEXT, expires INTEGER NOT NULL DEFAULT 0, phase TEXT NOT NULL DEFAULT 'idle', result TEXT)";
export async function onRequest({request,env}){
 const op=new URL(request.url).searchParams.get("op")||"status";
 if(!["status","command","sync"].includes(op))return reply({error:"Not found"},404);
 const method=op==="status"?"GET":"POST";
 if(request.method!==method)return reply({error:"Method not allowed"},405);
 if(!env.JAM_DB||!env.JAM_WEB_TOKEN||!env.JAM_GATEWAY_TOKEN)return reply({error:"Remote gateway not configured"},503);
 if(!await verify(request,op==="sync"?env.JAM_GATEWAY_TOKEN:env.JAM_WEB_TOKEN))return reply({error:"Unauthorized"},401);
 try{
  const db=env.JAM_DB,now=Date.now();
  await db.prepare(schema).run();
  if(op==="status"){
   const r=await db.prepare("SELECT snapshot,seen,cmd_id,phase,expires,result FROM jam_state WHERE id=1").first();
   if(!r)return reply({online:false,state:null,command:null});
   const online=!!r.snapshot&&now-r.seen<18000;
   const phase=["queued","claimed"].includes(r.phase)&&r.expires<now?"expired":r.phase;
   return reply({online,state:online?JSON.parse(r.snapshot):null,seen:r.seen,command:r.cmd_id?{id:r.cmd_id,phase,result:r.result}:null});
  }
  if(Number(request.headers.get("Content-Length")||0)>8192)return reply({error:"Payload too large"},413);
  const raw=await request.text();if(raw.length>8192)return reply({error:"Payload too large"},413);
  let data;try{data=JSON.parse(raw)}catch{return reply({error:"Invalid JSON"},400)}
  if(op==="command"){
   if(!validCommand(data))return reply({error:"Invalid command"},400);
   const id=crypto.randomUUID(),cmd={action:data.action,relay:[2,3].includes(data.relay)?data.relay:null};
   const r=await db.prepare("UPDATE jam_state SET command=?,cmd_id=?,expires=?,phase='queued',result=NULL WHERE id=1 AND snapshot IS NOT NULL AND seen>? AND (phase NOT IN ('queued','claimed') OR expires<?) RETURNING cmd_id").bind(JSON.stringify(cmd),id,now+20000,now-18000,now).first();
   if(!r)return reply({error:"Perangkat offline atau perintah sebelumnya masih diproses"},409);
   return reply({id,phase:"queued"},202);
  }
  if(!data||typeof data!=="object"||(data.state!==null&&!validState(data.state)))return reply({error:"Invalid device state"},400);
  await db.prepare("INSERT INTO jam_state(id,snapshot,seen) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET snapshot=excluded.snapshot,seen=excluded.seen").bind(data.state===null?null:JSON.stringify(data.state),now).run();
  if(data.ack&&typeof data.ack.id==="string"&&["ok","failed"].includes(data.ack.result)){
   await db.prepare("UPDATE jam_state SET phase=?,result=?,command=NULL WHERE id=1 AND cmd_id=? AND phase='claimed'").bind(data.ack.result==="ok"?"done":"failed",data.ack.result,data.ack.id).run();
  }
  if(data.state===null)return reply({command:null});
  const c=await db.prepare("UPDATE jam_state SET phase='claimed' WHERE id=1 AND phase='queued' AND expires>? RETURNING command,cmd_id,expires").bind(now).first();
  return reply({command:c?{...JSON.parse(c.command),id:c.cmd_id,expires:c.expires}:null});
 }catch(e){return reply({error:"Service unavailable"},503)}
}
