// The outage demo on the front page. A separate file, so the security policy can block inline scripts.
{
const $=i=>document.getElementById(i);
const actor=(body,dark,extra)=>`<ellipse cy="4" rx="78" ry="12" fill="#2b0912" opacity=".45"/>
<path d="M-28-34v32h-20M28-34v32h20" stroke="${dark}" stroke-width="13" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
<rect x="-66" y="-232" width="132" height="204" rx="18" fill="url(#${body})"/><path d="M40-232h8q18 0 18 18v168q0 18-18 18h-8z" fill="${dark}" opacity=".35"/>
<rect x="-50" y="-214" width="88" height="66" rx="10" fill="#2b0912"/>
<g class="alive"><circle cx="-26" cy="-188" r="7" fill="#ffe9ae"/><circle cx="14" cy="-188" r="7" fill="#ffe9ae"/><path d="M-22-170q16 14 32 0" stroke="#ffe9ae" stroke-width="5" fill="none" stroke-linecap="round"/></g>
<g class="dead" stroke="#ff8d83" stroke-width="5" stroke-linecap="round" fill="none"><path d="M-33-195l14 14m0-14l-14 14M7-195l14 14m0-14l-14 14M-20-162q14-12 28 0"/></g>
<g fill="${dark}"><rect x="-50" y="-134" width="88" height="22" rx="5"/><rect x="-50" y="-104" width="88" height="22" rx="5"/><rect x="-50" y="-74" width="88" height="22" rx="5"/></g>
<g fill="#ffe9ae"><circle cx="-38" cy="-123" r="4"/><circle cx="-38" cy="-93" r="4"/><circle cx="-38" cy="-63" r="4"/></g>${extra}`;
$('lead').innerHTML=`<g class="actor" id="leadA">${actor('steel','#75687a','<path d="M-34-236h68M-24-236v-46h48v46" fill="#2b0912" stroke="#2b0912" stroke-width="12" stroke-linejoin="round" stroke-linecap="round"/><path d="M-24-246h48" stroke="#d9203c" stroke-width="9"/>')}</g>`;
$('sub').innerHTML=`<g class="actor" id="subA">${actor('mint','#a83a45','<path d="M62-120q34 4 40-26" stroke="#a83a45" stroke-width="13" stroke-linecap="round" fill="none"/><g transform="rotate(10 106 -160)"><rect x="80" y="-196" width="56" height="68" rx="4" fill="#fff"/><path d="M90-180h36M90-168h36M90-156h26M90-144h32" stroke="#b3122c" stroke-width="4"/></g><path d="M0-232l-28-16v32zM0-232l28-16v32z" transform="translate(-6 88)" fill="#fff"/>')}</g>`;
let c='';
for(let i=0;i<5;i++){const w=52,x=i*w;for(const f of [0,1])c+=`<path d="M${x} 0h${w+2}v${400-i*14}q${-w/2} 22 ${-w-2} 0z" fill="url(#fold)"${f?' transform="matrix(-1 0 0 1 1200 0)"':''}/>`}
for(let i=0;i<10;i++)c+=`<path d="M${i*120} 0h122v44q-61 62-122 0z" fill="url(#fold)"/><path d="M${i*120} 44q61 62 122 0" stroke="#ffe9ae" stroke-width="7" fill="none"/>`;
$('curtains').innerHTML=c;

let resetCopy;
$('copy').onclick=async()=>{
 const label=$('copy').querySelector('span');
 clearTimeout(resetCopy);
 try{await navigator.clipboard.writeText($('init').textContent);label.textContent='Copied'}
 catch{
  const range=document.createRange();range.selectNodeContents($('init'));
  const selection=window.getSelection();selection.removeAllRanges();selection.addRange(range);
  label.textContent='Selected';
 }
 resetCopy=setTimeout(()=>label.textContent='Copy',2200);
};

const reqs=[
 {n:'GET /orders/ORD-1042',live:{id:'ORD-1042',status:'pending',total:19.9}},
 {n:'GET /orders/ORD-7777',live:{id:'ORD-7777',status:'delivered',total:84.5},syn:{id:'ORD-7777',status:'shipped',total:39.8}},
 {n:'POST /orders',write:true,live:{id:'ORD-1045',status:'pending',total:62}}];
const seen=new Set([0]);let down=true,cur=0;
const ask=i=>{cur=i;const r=reqs[i];
 const rejected=down&&r.write;
 const match=!down?'live':rejected?'write-rejected':seen.has(i)?'exact':'learned';
 const src={live:'live',exact:'recording',learned:'synthetic','write-rejected':'none'}[match];
 const status=rejected?'503 Service Unavailable':r.write?'201 Created':'200 OK';
 const reason='service down (HTTP 503)';
 const body=rejected?{error:'understub: mocked writes disabled',reason}:match==='learned'?r.syn:r.live;
 if(!down)seen.add(i);
 const why={
  live:r.write?'The service created the order. The rejection policy only applies when a write would be mocked.':'The live service answered. Take it down again to replay this recording.',
  exact:'This request matches a saved response. Understub can replay the order exactly as it came back.',
  learned:'There’s no recording for this ID. Understub used the structure of earlier orders and filled in the requested ID.',
  'write-rejected':'The service is down. With writes: reject, Understub returns an error instead of pretending the order was created.'
 };
 $('leadA').style.transform=down?'translate(378px,466px) rotate(-11deg)':'translate(600px,466px)';
 $('subA').style.transform=down?'translate(600px,466px)':'translate(835px,440px) scale(.86)';
 $('leadA').classList.toggle('down',down);
 $('power').textContent=down?'Bring the orders service back':'Take the orders service down';
 $('reqs').innerHTML=reqs.map((q,j)=>`<button id="r${j}" aria-pressed="${j===cur}"><code>${q.n}</code><span>${q.write?'Reject if down':seen.has(j)?'Recorded':'New ID'}</span></button>`).join('');
 $('out').innerHTML=`${r.n}\n\nHTTP/1.1 ${status}\n<b>x-understub-source: ${src}\nx-understub-match: ${match}</b>${down?'\nx-understub-reason: '+reason:''}\n\n${JSON.stringify(body,null,2)}`;
 $('why').textContent=why[match];
};
$('power').onclick=()=>{down=!down;ask(cur)};
$('reqs').onclick=e=>{const b=e.target.closest('button');if(b){const i=+b.id.slice(1);ask(i);$('r'+i).focus()}};
ask(0);
}
