/** The status page. Everything from the server is added with textContent, never as markup. */
export const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Understub status</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%23b3122c'/%3E%3Crect x='4' y='4' width='24' height='16' rx='5' fill='%232b0912'/%3E%3Ccircle cx='11' cy='10' r='2.200' fill='%23ffe9ae'/%3E%3Ccircle cx='21' cy='10' r='2.200' fill='%23ffe9ae'/%3E%3Cpath d='M16 24.500L8.500 20.500v8zM16 24.500l7.500-4v8z' fill='%23fff'/%3E%3C/svg%3E">
<style>
:root{color-scheme:light dark;--bg:light-dark(#fff6f3,#1d070d);--card:light-dark(#fff,#2f0d18);--ink:light-dark(#2b0912,#ffe4dd);--soft:light-dark(#75505a,#cfa6a4);--line:light-dark(#ecd2cb,#53202e);--red:#b3122c;--mock:light-dark(#ffe9ae,#ffe08a)}
*{box-sizing:border-box;min-width:0}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,sans-serif}
main,header>div{max-width:1000px;margin:auto;padding:0 max(4vw,16px)}header{background:var(--red);color:#fff;padding:14px 0}header>div{display:flex;flex-wrap:wrap;gap:4px 16px;align-items:baseline}
h1{font-size:20px;margin:0 auto 0 0}h2{font-size:20px;margin:36px 0 10px}p{margin:0}
#say{font-weight:600}.soft{color:var(--soft);font-size:14px}
article{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 18px;margin-top:12px;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px 20px;align-items:center}
article h3{margin:0;font-size:18px;display:flex;flex-wrap:wrap;gap:4px 10px;align-items:center}
.tag{font-size:14px;font-weight:600;padding:1px 10px;border-radius:99px;border:1px solid var(--line)}.tag.mock{background:var(--mock);color:#2b0912;border-color:transparent}
.modes{display:flex;border:1px solid var(--line);border-radius:9px;overflow:hidden}
button{font:600 15px system-ui,sans-serif;min-height:44px;padding:6px 16px;border:0;background:none;color:inherit;cursor:pointer}
.modes button[aria-pressed=true]{background:var(--red);color:#fff}button:disabled{opacity:.45;cursor:not-allowed}
button:focus-visible,input:focus-visible{outline:3px solid var(--red);outline-offset:2px}
.link{text-decoration:underline;padding:6px 0;min-height:32px;font-size:14px}
footer{margin:36px 0 28px;padding-top:18px;border-top:1px solid var(--line)}footer p{margin:0 0 8px;max-width:68ch}footer nav{display:flex;flex-wrap:wrap;gap:0 22px}footer a{color:inherit;font-weight:600;padding:8px 0;text-underline-offset:3px}a:focus-visible{outline:3px solid var(--red);outline-offset:2px}
ul{list-style:none;margin:0;padding:0}li{padding:10px 0;border-top:1px solid var(--line);overflow-wrap:anywhere}li b{font-weight:600}
form{display:none;gap:8px;flex-wrap:wrap;margin-top:16px;align-items:end}form.on{display:flex}input{font:16px system-ui;min-height:44px;padding:6px 10px;border:1px solid var(--soft);border-radius:8px;background:var(--card);color:inherit}form button{background:var(--red);color:#fff;border-radius:8px}
#err{color:light-dark(#b3122c,#ff9d94);font-weight:600;margin-top:12px}
@media(max-width:620px){article{grid-template-columns:minmax(0,1fr)}.modes{justify-self:start}}
</style></head><body>
<header><div><h1>Understub</h1><span id="say" role="status">Loading…</span></div></header>
<main>
<form id="auth"><label>Token<br><input id="token" type="password" autocomplete="off"></label><button>Unlock switches</button></form>
<p id="err" role="alert"></p>
<section id="services" aria-label="Services"></section>
<h2>API changes</h2><ul id="changes"></ul>
<h2>Recent outages</h2><ul id="outages"></ul>
<p class="soft" id="stored" style="margin:28px 0 0">Mode changes last until Understub restarts.</p>
<footer>
<p><b>What is this?</b> Understub sits between your app and the services it calls. When one goes down or isn’t built yet, it answers with recorded or made-up data, and marks every such response.</p>
<nav aria-label="About Understub"><a href="https://understub.com" target="_blank" rel="noopener noreferrer">understub.com</a><a href="https://github.com/understub/understub#readme" target="_blank" rel="noopener noreferrer">Documentation</a><a href="https://github.com/understub/understub/issues" target="_blank" rel="noopener noreferrer">Report a problem</a></nav>
</footer>
</main>
<script>{
const $=i=>document.getElementById(i);
const el=(tag,props={},...kids)=>{const e=Object.assign(document.createElement(tag),props);e.append(...kids);return e};
let token='';try{token=sessionStorage.getItem('understub-token')||''}catch{}
const call=async(path,body)=>{
  const headers={};if(token)headers.authorization='Bearer '+token;if(body)headers['content-type']='application/json';
  const r=await fetch('/__understub/'+path,{method:body?'POST':'GET',headers,body:body&&JSON.stringify(body)});
  const j=await r.json();if(!r.ok)throw new Error(j.error||'HTTP '+r.status);return j};
const when=t=>new Date(t).toLocaleString([], {dateStyle:'medium',timeStyle:'short'});
const lasted=(a,b)=>{const s=Math.max(1,Math.round((new Date(b)-new Date(a))/1000));return s<60?s+' s':s<3600?Math.round(s/60)+' min':(s/3600).toFixed(1)+' h'};
const NAMES={auto:'Auto',live:'Live',mock:'Mock'};
let last='';
const act=async(path,body)=>{try{await call(path,body);$('err').textContent='';last='';await load()}catch(e){$('err').textContent=e.message}};
const draw=d=>{
  const mocked=d.services.filter(s=>s.serving==='mock');
  $('say').textContent=mocked.length?mocked.length+' of '+d.services.length+' services mocked':'Everything is live';
  document.title=(mocked.length?'('+mocked.length+' mocked) ':'')+'Understub status';
  $('auth').className=d.needsToken&&!d.canControl?'on':'';
  const active=document.activeElement?.id;
  $('services').replaceChildren(...d.services.map(s=>{
    if(!d.canControl)return el('article',{},el('h3',{textContent:s.name}),el('span',{className:'tag '+s.serving,textContent:s.serving==='mock'?'Mocked':'Live'}));
    const facts=[s.recordings+(s.recordings===1?' recording':' recordings'),s.endpoints+(s.endpoints===1?' endpoint':' endpoints')+' learned'];
    if(s.openapiOperations)facts.push(s.openapiOperations+' from OpenAPI');
    const why=s.serving==='mock'?(s.mode==='mock'?'Mocked because it is set to Mock.':'Mocked because the service is down: '+(s.lastError||'unknown reason')+'.'):s.lastError?'Last problem: '+s.lastError+'.':'';
    const info=el('div',{},
      el('h3',{},s.name,el('span',{className:'tag '+s.serving,textContent:s.serving==='mock'?'Mocked':'Live'})),
      el('p',{className:'soft',textContent:s.prefix+(s.target?' → '+s.target+(s.tlds.length>1?' (and '+s.tlds.slice(1).map(t=>'.'+t).join(', ')+')':''):' (no live service yet)')+' · '+facts.join(' · ')}));
    if(why)info.append(el('p',{textContent:why}));
    if(s.remembered)info.append(el('p',{},s.remembered+' mocked change'+(s.remembered>1?'s':'')+' remembered. ',el('button',{id:'forget-'+s.name,className:'link',textContent:'Forget them',disabled:!d.canControl,onclick:()=>act('forget',{service:s.name})})));
    const modes=el('div',{className:'modes'},...['auto','live','mock'].map(m=>{
      const b=el('button',{id:m+'-'+s.name,type:'button',textContent:NAMES[m],disabled:!d.canControl||(m!=='mock'&&!s.target),onclick:()=>act('mode',{service:s.name,mode:m})});
      b.setAttribute('aria-pressed',s.mode===m);return b}));
    modes.setAttribute('role','group');modes.setAttribute('aria-label','Mode for '+s.name);
    return el('article',{},info,modes)}));
  if(active)$(active)?.focus();
  if(d.database)$('stored').textContent=d.database.connected?'Shared with all instances through the database.':'The database is not answering, so this instance works from its own memory. Changes are shared once it is back.';
  if(!d.canControl){
    $('stored').textContent='Detailed status requires administrator access.';
    for(const id of ['changes','outages'])$(id).replaceChildren(el('li',{textContent:'Details hidden.'}));
    return}
  if(!d.database)$('stored').textContent='Mode changes last until Understub restarts.';
  const none=t=>[el('li',{className:'soft',textContent:t})];
  $('changes').replaceChildren(...(d.changes.length?d.changes.map(c=>el('li',{},el('b',{textContent:c.message}),el('div',{className:'soft',textContent:c.service+' · '+c.endpoint+' · compared with '+(c.source==='spec'?'the spec':c.source)+' · last seen '+when(c.lastSeen)}))):none('None seen. Live responses match what came before.')));
  $('outages').replaceChildren(...(d.outages.length?d.outages.map(o=>{const s=d.services.find(x=>x.name===o.service);const on=!o.endedAt&&s?.serving==='mock'&&s.mode==='auto';
    return el('li',{},el('b',{textContent:o.service+': '+o.reason}),el('div',{className:'soft',textContent:when(o.startedAt)+(o.endedAt?' · lasted '+lasted(o.startedAt,o.endedAt):on?' · still going on':'')+' · '+o.endpoints.length+' endpoint'+(o.endpoints.length===1?'':'s')+' affected'}))}):none('None recorded yet.')));
};
const load=async()=>{try{const d=await call('status');const now=JSON.stringify(d);if(now!==last){last=now;draw(d)}}catch{last='';$('say').textContent='Understub is not answering'}};
$('auth').onsubmit=async e=>{e.preventDefault();token=$('token').value.trim();const d=await call('status').catch(()=>null);
  if(d?.canControl){try{sessionStorage.setItem('understub-token',token)}catch{}$('token').value='';$('err').textContent=''}else{token='';$('err').textContent='That token is not right.'}
  last='';load()};
load();setInterval(()=>document.hidden||load(),2000);
}</script></body></html>`;
