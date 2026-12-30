/**
 * A small button for web apps, shown while something is mocked. It opens a panel with the page's own
 * requests and the mode switches. Lives in a shadow root, so it and the app cannot style each other.
 * Text from responses and the server is only ever added with textContent.
 */
export const WIDGET = `(()=>{
'use strict';
if(window.__understub)return;window.__understub=true;
const script=document.currentScript;
const base=new URL('.',script.src).href; // ends with /__understub/
const origin=new URL(base).origin;
const left=script.dataset.position==='left';
const store={get:k=>{try{return sessionStorage.getItem(k)}catch{return null}},set:(k,v)=>{try{sessionStorage.setItem(k,v)}catch{}}};

const seen=[];let status=null,open=store.get('understub-open')==='1',changed=false,problem='',soon;
const note=(method,url,code,source,match)=>{
  if(!source)return;
  let path='…';try{const u=new URL(url,location.href);path=(u.origin===origin?'':u.host)+u.pathname}catch{}
  seen.unshift({method:String(method).toUpperCase(),path,code,source,match});
  if(seen.length>50)seen.pop();
  // Update the count right away, once per burst of requests.
  if(source!=='live'){clearTimeout(soon);soon=setTimeout(refresh,150)}
  draw();
};
const realFetch=window.fetch;
window.fetch=function(input,init){
  const result=realFetch.apply(this,arguments);
  result.then(r=>{try{const q=input instanceof Request?input:null;note(init?.method||q?.method||'GET',r.url||q?.url||String(input),r.status,r.headers.get('x-understub-source'),r.headers.get('x-understub-match'))}catch{}},()=>{});
  return result};
const {open:xhrOpen,send:xhrSend}=XMLHttpRequest.prototype;
const about=new WeakMap();
XMLHttpRequest.prototype.open=function(method,url){about.set(this,[method,String(url)]);return xhrOpen.apply(this,arguments)};
XMLHttpRequest.prototype.send=function(){
  this.addEventListener('loadend',()=>{try{const [method,url]=about.get(this)||['GET',''];
    // Reading all headers avoids the console error for asking for one that is not exposed.
    const line=(this.getAllResponseHeaders()||'').split('\\r\\n').find(l=>/^x-understub-source:/i.test(l));
    note(method,this.responseURL||url,this.status,line&&line.split(':')[1].trim(),line&&this.getResponseHeader('x-understub-match'))}catch{}},{once:true});
  return xhrSend.apply(this,arguments)};

const css=':host{all:initial;color-scheme:light dark;--card:light-dark(#fff,#2b0b16);--ink:light-dark(#2b0912,#ffe4dd);--soft:light-dark(#75505a,#d2aaa7);--line:light-dark(#ecd2cb,#56232f);--red:#b3122c;--mock:#ffe08a}'
+'*{box-sizing:border-box;min-width:0}[hidden]{display:none!important}'
+'#root{position:fixed;z-index:2147483000;bottom:max(16px,env(safe-area-inset-bottom));right:16px;font:14px/1.45 system-ui,sans-serif;color:var(--ink);display:flex;flex-direction:column;align-items:flex-end;gap:10px}'
+'#root.left{right:auto;left:16px;align-items:flex-start}'
+'button{font:600 14px system-ui,sans-serif;color:inherit;background:none;border:0;cursor:pointer;margin:0}button:focus-visible,a:focus-visible{outline:3px solid #ffb02e;outline-offset:2px}button:disabled{opacity:.45;cursor:not-allowed}'
+'#fab{position:relative;width:54px;height:54px;border-radius:17px;padding:0;box-shadow:0 6px 20px #0005;transition:transform .15s}#fab:hover{transform:translateY(-2px)}#fab svg{display:block;width:54px;height:54px}'
+'#n{position:absolute;top:-6px;right:-6px;min-width:22px;height:22px;padding:0 6px;border-radius:11px;background:var(--mock);color:#2b0912;font:700 13px/22px system-ui,sans-serif;text-align:center}'
+'#box{width:min(400px,calc(100vw - 32px));max-height:min(560px,calc(100vh - 110px));display:flex;flex-direction:column;background:var(--card);border:1px solid var(--line);border-radius:16px;box-shadow:0 16px 48px #0006;overflow:hidden}'
+'header{background:var(--red);color:#fff;display:flex;align-items:center;gap:10px;padding:8px 8px 8px 16px}header strong{font-size:15px;margin-right:auto}#x{width:40px;height:40px;font-size:20px;border-radius:10px}#x:hover{background:#fff3}'
+'#in{overflow:auto;overscroll-behavior:contain;padding:4px 16px 14px}h2{font-size:14px;margin:14px 0 4px}p{margin:4px 0}.soft{color:var(--soft)}'
+'.s,.r{padding:9px 0;border-top:1px solid var(--line)}.s{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center}.s>div:first-child{flex:1 1 130px;overflow-wrap:anywhere}'
+'.m{display:flex;border:1px solid var(--line);border-radius:9px;overflow:hidden}.m button{min-height:36px;padding:4px 11px}.m [aria-pressed=true]{background:var(--red);color:#fff}'
+'.r{display:flex;gap:10px;align-items:baseline}.r code{flex:1;font:13px ui-monospace,monospace;overflow-wrap:anywhere}'
+'.t{flex:none;font-size:13px;font-weight:600;padding:0 8px;border-radius:9px;border:1px solid var(--line)}.t.mock{background:var(--mock);color:#2b0912;border-color:transparent}'
+'#again{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:12px;padding:8px 8px 8px 12px;border-radius:10px;background:var(--mock);color:#2b0912}#again button{background:#2b0912;color:#fff;border-radius:8px;min-height:36px;padding:4px 12px}'
+'#bad{color:light-dark(#b3122c,#ff9d94);font-weight:600}footer{border-top:1px solid var(--line);padding:10px 16px;display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px 16px}a{color:inherit;font-weight:600}'
+'@media(prefers-reduced-motion:reduce){#fab{transition:none}}';
const FACE='<svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="10" fill="#b3122c"/><rect x="4" y="4" width="24" height="16" rx="5" fill="#2b0912"/><circle cx="11" cy="10" r="2.200" fill="#ffe9ae"/><circle cx="21" cy="10" r="2.200" fill="#ffe9ae"/><path d="M12 14.400q4 3.400 8 0" fill="none" stroke="#ffe9ae" stroke-width="2" stroke-linecap="round"/><path d="M16 24.500L8.500 20.500v8zM16 24.500l7.500-4v8z" fill="#fff"/></svg>';

const host=document.createElement('understub-widget');
const root=host.attachShadow({mode:'open'});
// Unlike a style element, this also works on pages with a strict content security policy.
const sheet=new CSSStyleSheet();sheet.replaceSync(css);root.adoptedStyleSheets=[sheet];
const el=(tag,props,...kids)=>{const e=Object.assign(document.createElement(tag),props);e.append(...kids);return e};
const $=id=>root.getElementById(id);
const count=el('span',{id:'n'});
const face=new DOMParser().parseFromString(FACE.replace('<svg','<svg xmlns="http://www.w3.org/2000/svg"'),'image/svg+xml').documentElement;
const fab=el('button',{id:'fab',type:'button',onclick:()=>toggle(!open)},document.importNode(face,true),count);
fab.setAttribute('aria-controls','box');
const title=el('strong',{});
const inner=el('div',{id:'in'});
const link=el('a',{href:base,target:'_blank',rel:'noopener',textContent:'Open the status page'});
const more=el('a',{href:'https://understub.com',target:'_blank',rel:'noopener noreferrer',textContent:'What is this?'});
const box=el('section',{id:'box',hidden:true},
  el('header',{},title,el('button',{id:'x',type:'button',ariaLabel:'Close',textContent:'×',onclick:()=>toggle(false)})),inner,el('footer',{},link,more));
box.setAttribute('role','dialog');box.setAttribute('aria-label','Understub');
const wrap=el('div',{id:'root',className:left?'left':'',hidden:true},box,fab);
root.append(wrap);
wrap.addEventListener('keydown',e=>{if(e.key==='Escape'&&open){e.stopPropagation();toggle(false)}});

const toggle=v=>{open=v;store.set('understub-open',v?'1':'0');draw();if(v){refresh();$('x').focus()}else fab.focus()};
const mocked=()=>status?status.services.filter(s=>s.serving==='mock'):[];
const LABEL={live:'Live',recording:'Recorded',synthetic:'Synthetic',none:'No mock'};
const setMode=async(service,mode)=>{
  try{const r=await realFetch(base+'mode',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({service,mode})});
    if(!r.ok)throw new Error((await r.json()).error);problem='';changed=true}
  catch(e){problem=e.message}
  await refresh()};
let last='';
const draw=()=>{
  const list=mocked(),fakes=seen.filter(r=>r.source!=='live').length;
  // Stay visible while open or after a switch, so that going live does not make it vanish mid-use.
  wrap.hidden=!(list.length||fakes||open||changed);
  if(wrap.hidden)return;
  const now=JSON.stringify([status,seen,open,changed,problem]);if(now===last)return;last=now;
  title.textContent=list.length?list.length+(list.length===1?' service is':' services are')+' mocked':'Everything is live now';
  count.textContent=list.length;count.hidden=!list.length;
  fab.setAttribute('aria-expanded',open);fab.setAttribute('aria-label',title.textContent+'. '+(open?'Close':'Open')+' Understub');
  box.hidden=!open;if(!open)return;
  const focus=root.activeElement?.id,top=inner.scrollTop,kids=[];
  if(changed)kids.push(el('div',{id:'again'},el('span',{textContent:'Reload to see the page with new data.'}),el('button',{id:'reload',type:'button',textContent:'Reload',onclick:()=>location.reload()})));
  if(problem)kids.push(el('p',{id:'bad',role:'alert',textContent:problem}));
  kids.push(el('h2',{textContent:'Services'}));
  if(!status)kids.push(el('p',{className:'soft',textContent:'Understub is not answering this page. Is its address listed under "cors"?'}));
  else for(const s of status.services){
    const why=s.serving!=='mock'?'Live':s.mode==='mock'?'Mocked by choice':'Down: '+(s.lastError||'unknown reason');
    const modes=el('div',{className:'m'},...['auto','live','mock'].map(m=>{
      const b=el('button',{id:m+'-'+s.name,type:'button',textContent:m[0].toUpperCase()+m.slice(1),disabled:!status.canControl||(m!=='mock'&&!s.target),onclick:()=>setMode(s.name,m)});
      b.setAttribute('aria-pressed',s.mode===m);return b}));
    modes.setAttribute('role','group');modes.setAttribute('aria-label','Mode for '+s.name);
    kids.push(el('div',{className:'s'},el('div',{},el('b',{textContent:s.name}),el('div',{className:'soft',textContent:why})),modes))}
  if(status&&!status.canControl)kids.push(el('p',{className:'soft',textContent:'To switch services, unlock the status page with the token.'}));
  kids.push(el('h2',{textContent:'Requests from this page'}));
  if(!seen.length)kids.push(el('p',{className:'soft',textContent:'None yet that went through Understub.'}));
  for(const r of seen)kids.push(el('div',{className:'r'},el('code',{textContent:r.method+' '+r.path}),el('span',{className:'soft',textContent:r.code}),el('span',{className:'t '+(r.source==='live'?'':'mock'),textContent:(LABEL[r.source]||r.source)+(r.match&&r.match!==r.source?' · '+r.match:'')})));
  inner.replaceChildren(...kids);inner.scrollTop=top;if(focus)$(focus)?.focus()};
const refresh=async()=>{
  try{const r=await realFetch(base+'status');status=r.ok?await r.json():null}catch{status=null}
  // Some apps replace the whole document while starting.
  if(!host.isConnected)document.documentElement.append(host);
  draw()};
refresh();setInterval(()=>document.hidden||refresh(),3000);
})();
`;
