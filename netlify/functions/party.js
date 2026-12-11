'use strict';

const crypto=require('node:crypto');
const {getStore}=require('@netlify/blobs');
const {read:hasAdminSession}=require('./admin-session');
const {storeName}=require('../lib/store-name');
// Party TV must see new messages immediately: read with strong consistency
// (no 60 s edge cache). If this runtime cannot do strong reads, fall back once
// to the normal reads so Party TV keeps working.
let strongReads=true;
function partyStore(opts){
 const strong=getStore({...opts,consistency:'strong'}),plain=getStore(opts);
 return {
  async get(key,o){if(strongReads){try{return await strong.get(key,o)}catch(e){if(e?.name!=='BlobsConsistencyError')throw e;strongReads=false;console.warn('Party: strong consistency niet beschikbaar, gewone reads gebruikt')}}return plain.get(key,o)},
  set:(...a)=>plain.set(...a),setJSON:(...a)=>plain.setJSON(...a),delete:(...a)=>plain.delete(...a)
 };
}
const headers={'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Access-Control-Allow-Origin':'https://level44unlocked.netlify.app'};
const reply=(statusCode,body)=>({statusCode,headers,body:JSON.stringify(body)});
const actions=['confetti','cheer','dance','levelup','heart','boss','fireworks','laser','jackpot','glitch'];
const parse=e=>{try{return JSON.parse(e.body||'{}')}catch{return null}};
const clean=s=>String(s||'').trim().slice(0,180);
async function authorized(token){
 const {GOOGLE_CLIENT_ID,ADMIN_GOOGLE_EMAIL}=process.env;
 if(!GOOGLE_CLIENT_ID||!ADMIN_GOOGLE_EMAIL||typeof token!=='string'||token.length>5000)return false;
 const r=await fetch('https://oauth2.googleapis.com/tokeninfo?id_token='+encodeURIComponent(token),{signal:AbortSignal.timeout(8000)});
 if(!r.ok)return false;
 const p=await r.json();
 return p.aud===GOOGLE_CLIENT_ID&&p.email_verified==='true'&&p.email?.toLowerCase()===ADMIN_GOOGLE_EMAIL.trim().toLowerCase()&&['accounts.google.com','https://accounts.google.com'].includes(p.iss);
}
exports.handler=async(event)=>{
 if(event.httpMethod!=='POST')return reply(405,{error:'Gebruik POST'});
 if((event.body||'').length>6000)return reply(413,{error:'Aanvraag te groot'});
 const data=parse(event);if(!data||typeof data.op!=='string')return reply(400,{error:'Ongeldige aanvraag'});
 try{
  let store;const name=storeName('level44-party-v1',event);
  try{store=partyStore({name})}catch(e){
   if(e?.name!=='MissingBlobsEnvironmentError')throw e;
   // Fallback for deployments without automatic Blobs context.
   // Reuse the existing server-side Netlify API token; never send it to clients.
   const token=process.env.NETLIFY_API_TOKEN;
   let siteID=process.env.NETLIFY_SITE_ID||process.env.SITE_ID;
   if(!token) return reply(503,{error:'Netlify Blobs vereist serverconfiguratie. NETLIFY_API_TOKEN ontbreekt.'});
   if(!siteID){
    const response=await fetch('https://api.netlify.com/api/v1/sites/level44unlocked.netlify.app',{headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(8000)});
    if(!response.ok)return reply(503,{error:'Site-ID kon niet worden opgehaald via Netlify API (HTTP '+response.status+').'});
    const site=await response.json();siteID=site.id;
   }
   if(!siteID)return reply(503,{error:'Netlify API gaf geen site-ID terug.'});
   store=partyStore({name,siteID,token});
  }
  const now=Date.now();
  if(data.op==='tv-control-poll'){
   return reply(200,{command:await store.get('tv-control-latest',{type:'json'})||null});
  }
  if(data.op==='feed'||data.op==='tv-poll'){
   // 'tv-poll' bundles feed and TV control in one call: Party TV needs one request instead of two.
   const [recent,approved,deleted,command]=await Promise.all([store.get('recent',{type:'json'}),store.get('approved',{type:'json'}),store.get('deleted-message-ids',{type:'json'}),data.op==='tv-poll'?store.get('tv-control-latest',{type:'json'}):null]);
   const feed={events:(recent||[]).filter(x=>now-x.at<120000).slice(-30),messages:(approved||[]).filter(x=>Number.isFinite(x.at)&&now-x.at<30*60*1000).slice(-60),deletedMessageIds:deleted||[]};
   if(data.op==='tv-poll')feed.command=command||null;
   return reply(200,feed);
  }
  if(data.op==='send'){
   const kind=data.kind==='action'?'action':data.kind==='message'?'message':null;
   if(!kind)return reply(400,{error:'Ongeldige actie'});
   const name=clean(data.name).slice(0,32)||'Player';
   const value=kind==='action'?String(data.value||''):clean(data.value);
   if(kind==='action'&&!actions.includes(value))return reply(400,{error:'Onbekende actie'});
   if(kind==='message'&&(value.length<2||value.length>180))return reply(400,{error:'Schrijf een bericht van 2 tot 180 tekens'});
   // Best-effort cooldown, not a transactional anti-abuse guarantee.
   const ip=(event.headers?.['x-nf-client-connection-ip']||event.headers?.['x-forwarded-for']||'unknown').split(',')[0].trim();
   // All guests on the home Wi-Fi share one IP, so the cooldown is per phone (random device id) and per kind.
   const device=typeof data.device==='string'&&/^[a-zA-Z0-9-]{8,64}$/.test(data.device)?data.device:'';
   const key='cool-'+kind+'-'+crypto.createHash('sha256').update(ip+'|'+device+'|'+new Date().toISOString().slice(0,10)).digest('hex');
   const last=Number(await store.get(key))||0;
   if(now-last<(kind==='action'?1000:4000))return reply(429,{error:kind==='action'?'Rustig, cowboy! Eén seconde en ge moogt opnieuw.':'Even ademhalen: over een paar seconden moogt ge weer een bericht sturen.'});
   await store.set(key,String(now));
   const item={id:crypto.randomUUID(),at:now,name,value};
   if(kind==='message'){
    // Public messages go live immediately and remain in a dated archive.
    const approved=await store.get('approved',{type:'json'})||[];
    await store.setJSON('approved',[...approved,{...item,at:now}].slice(-120));
    const archive=await store.get('archive-index',{type:'json'})||[];
    await store.set('archive-'+item.id,JSON.stringify(item));
    await store.setJSON('archive-index',[item.id,...archive].slice(0,5000));
    return reply(200,{ok:true,status:'live'});
   }
   const recent=await store.get('recent',{type:'json'})||[];
   await store.setJSON('recent',[...recent.filter(x=>now-x.at<120000),item].slice(-60));
   return reply(200,{ok:true,status:'live'});
  }
  if(data.op==='admin'){
   if(!hasAdminSession(event)&&!await authorized(data.idToken))return reply(403,{error:'Geen toegang'});
   const pendingIds=await store.get('pending-index',{type:'json'})||[];
   if(data.command==='tv-control'){
    const action=String(data.action||'');
    const allowed=['playlist-large','playlist-small','playlist-switch','queue-clear','power-clear','power-stop','power-laser','power-dance','power-confetti','power-fireworks','message-demo','status'];
    if(!allowed.includes(action))return reply(400,{error:'Onbekende testactie'});
    if(action==='status')return reply(200,{ok:true,command:await store.get('tv-control-latest',{type:'json'})});
    const command={id:crypto.randomUUID(),action,at:now};
    await store.setJSON('tv-control-latest',command);
    return reply(200,{ok:true,command});
   }
   if(data.command==='archive'){
    const ids=await store.get('archive-index',{type:'json'})||[];
    const entries=(await Promise.all(ids.slice(0,500).map(id=>store.get('archive-'+id,{type:'json'})))).filter(Boolean);
    return reply(200,{messages:entries});
   }
   if(data.command==='delete-message'||data.command==='clear-messages'){
    // This index exclusively contains standalone Party Controller messages.
    // RSVP and Spotify music requests live in separate storage and are untouched.
    const ids=await store.get('archive-index',{type:'json'})||[];
    const selected=data.command==='clear-messages'?ids:[String(data.id||'')];
    if(data.command==='delete-message'&&!ids.includes(selected[0]))return reply(404,{error:'Bericht niet gevonden'});
    const remove=new Set(selected);
    const approved=await store.get('approved',{type:'json'})||[];
    // Remove from the live feed first; archive deletion may take longer.
    await store.setJSON('approved',approved.filter(item=>!remove.has(item.id)));
    // Keep an explicit deletion marker for TV clients that have already queued messages.
    const deleted=await store.get('deleted-message-ids',{type:'json'})||[];
    await store.setJSON('deleted-message-ids',[...new Set([...deleted,...selected])].slice(-5000));
    await store.setJSON('archive-index',ids.filter(id=>!remove.has(id)));
    for(let i=0;i<selected.length;i+=40)await Promise.all(selected.slice(i,i+40).map(id=>store.delete('archive-'+id)));
    return reply(200,{ok:true,deleted:selected.length});
   }
   if(data.command==='list'){
    const pending=(await Promise.all(pendingIds.slice(0,150).map(id=>store.get('pending-'+id,{type:'json'})))).filter(Boolean);
    return reply(200,{pending});
   }
   if(!['approve','reject'].includes(data.command)||typeof data.id!=='string'||!pendingIds.includes(data.id))return reply(400,{error:'Ongeldige opdracht'});
   const item=await store.get('pending-'+data.id,{type:'json'});
   if(!item)return reply(404,{error:'Bericht niet gevonden'});
   if(data.command==='approve'){
    const approved=await store.get('approved',{type:'json'})||[];
    await store.setJSON('approved',[{...item,at:now},...approved].slice(0,30));
   }
   await store.setJSON('pending-index',pendingIds.filter(id=>id!==data.id));
   await store.delete('pending-'+data.id);
   return reply(200,{ok:true});
  }
  return reply(400,{error:'Onbekende opdracht'});
 }catch(e){console.error('Party function error',e);return reply(503,{error:'Party TV tijdelijk niet beschikbaar. Controleer Netlify Blobs.'})}
};
