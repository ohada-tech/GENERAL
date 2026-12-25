/** עמוד הלקוח: סרטון עם הערות לפי זמן, סטורי בורד ותסריט, במסך אחד עם לשוניות. בלי מידע פנימי ובלי מספרי גרסאות. */
import { HTML_ICON } from './html-icons.js';
import type { ScriptContent } from '@apos/shared';
import type { BrandImage } from './branding.js';
import type { PageApprovals, PageSection, PageShot } from './client-page.js';
import { studioLogo } from './storyboard-html.js';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const lines = (s: string) => esc(s.trim()).replace(/\r?\n/g, '<br>');
const tc = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

const HE = {
  video: 'הסרטון', storyboard: 'סטורי בורד', script: 'תסריט', shot: 'שוט', narration: 'קריינות', onScreen: 'טקסט על המסך',
  hint: 'עוצרים את הסרטון ברגע הרלוונטי וכותבים. הזמן נשמר לבד.', hintSb: 'לחיצה על שוט פותחת אותו גדול ומאפשרת להשאיר הערה.', hintScript: 'רוצים לשנות ניסוח? אפשר לערוך ישר בתוך התסריט ולשלוח אלינו.',
  write: 'מה לשנות כאן?', at: 'הערה ב-', whole: 'על כל הסרטון', add: 'הוסף הערה', send: 'שליחת ההערות', name: 'השם שלך', sentHead: 'הערות שכבר נשלחו', mine: 'הערות לשליחה', none: 'עוד אין הערות. אפשר לכתוב כמה שרוצים ולשלוח הכול יחד.',
  approve: { video: 'הסרטון מאושר', storyboard: 'הסטורי בורד מאושר', script: 'התסריט מאושר' }, sure: 'לחיצה נוספת לאישור', approved: 'אושר', thanks: 'ההערות נשלחו, תודה!', fail: 'השליחה לא הצליחה. ההערות נשמרו כאן, אפשר לנסות שוב.', edit: 'עריכה והערות בתסריט', del: 'מחיקה', close: 'סגירה', noImage: 'התמונה תתווסף בהמשך', count: 'הערות',
};
const EN: typeof HE = {
  video: 'Video', storyboard: 'Storyboard', script: 'Script', shot: 'Shot', narration: 'Narration', onScreen: 'On-screen text',
  hint: 'Pause at the right moment and write. The time is saved for you.', hintSb: 'Click a shot to see it large and leave a note.', hintScript: 'Want different wording? Edit right inside the script and send it to us.',
  write: 'What should change here?', at: 'Note at ', whole: 'About the whole video', add: 'Add note', send: 'Send notes', name: 'Your name', sentHead: 'Already sent', mine: 'Ready to send', none: 'No notes yet. Write as many as you like, then send them together.',
  approve: { video: 'Approve the video', storyboard: 'Approve the storyboard', script: 'Approve the script' }, sure: 'Click again to approve', approved: 'Approved', thanks: 'Notes sent, thank you!', fail: 'Sending failed. Your notes are saved here, please try again.', edit: 'Edit and comment on the script', del: 'Delete', close: 'Close', noImage: 'Image coming soon', count: 'notes',
};

export function clientPageHtml(input: {
  token: string;
  nonce: string;
  projectName: string;
  clientName: string;
  english: boolean;
  genesis: boolean;
  genesisLogo: BrandImage | null;
  updatedAt: string;
  videoAssetId: string | null;
  shots: PageShot[] | null;
  aspectRatio: string;
  script: ScriptContent | null;
  scriptToken: string | null;
  approvals: PageApprovals;
  notes: Array<{ shotNumber: number | null; atSec: number | null; text: string }>;
}): string {
  const en = input.english;
  const L = en ? EN : HE;
  const g = input.genesisLogo;
  const logo = input.genesis ? (g ? `data:image/${g.type === 'jpg' ? 'jpeg' : g.type};base64,${g.data.toString('base64')}` : null) : studioLogo();
  // שם הפרויקט נכתב ללקוח בלי מקף ארוך, ובכיוון של העמוד (שם מותג באנגלית לא הופך את השורה)
  const title = input.projectName.replace(/\s+[—–]\s+/g, ' · ');
  const maker = input.genesis ? 'Genesis' : 'Ohad Alfi · AI Production Studio';
  const file = (id: string, w?: number) => `/c/${input.token}/file/${id}${w ? `?w=${w}` : ''}`;
  const tabs = (['video', 'storyboard', 'script'] as PageSection[]).filter((s) => (s === 'video' ? input.videoAssetId : s === 'storyboard' ? input.shots : input.script));
  const [aw, ah] = (input.aspectRatio || '16:9').split(':').map(Number);
  const ratio = aw && ah ? `${aw} / ${ah}` : '16 / 9';
  const approve = (s: PageSection) =>
    input.approvals[s] ? `<span class="done">${HTML_ICON.check} ${L.approved}</span>` : `<button class="ok" data-approve="${s}">${L.approve[s]}</button>`;
  const sent = (list: typeof input.notes) =>
    list.length ? `<div class="sent"><h3>${L.sentHead}</h3>${list.map((n) => `<p>${n.atSec != null ? `<b>${tc(n.atSec)}</b> ` : n.shotNumber != null ? `<b>${L.shot} ${n.shotNumber}</b> ` : ''}${esc(n.text)}</p>`).join('')}</div>` : '';

  const panel: Record<PageSection, () => string> = {
    video: () => `<div class="v"><div class="screen"><video id="vid" src="${file(input.videoAssetId!)}" controls playsinline preload="metadata"></video></div>
      <div class="side"><p class="hint">${L.hint}</p>
        <div class="box"><div class="when"><b id="when">${L.at}0:00</b><label><input type="checkbox" id="whole"> ${L.whole}</label></div>
        <textarea id="vtext" maxlength="450" placeholder="${L.write}"></textarea><button class="add" id="vadd">${L.add}</button></div>
        <div data-list="video"></div>${sent(input.notes.filter((n) => n.shotNumber == null))}
        <div class="end">${approve('video')}</div></div></div>`,
    storyboard: () => `<div class="top"><p class="hint">${L.hintSb}</p>${approve('storyboard')}</div>
      <div class="grid">${input.shots!
        .map((s) => `<button class="card" data-shot="${esc(s.id)}" data-n="${s.number}"${s.assetId ? ` data-src="${file(s.assetId, 1280)}"` : ''}>${s.assetId ? `<img src="${file(s.assetId, 640)}" alt="" loading="lazy">` : `<span class="noimg">${L.noImage}</span>`}<span class="cap"><b>${s.number}</b><span>${lines(s.narration || s.action)}</span></span><i data-count="${esc(s.id)}"></i></button>`)
        .join('')}</div>
      <div data-list="storyboard"></div>${sent(input.notes.filter((n) => n.shotNumber != null))}`,
    script: () => `<div class="top"><p class="hint">${input.scriptToken ? L.hintScript : ''}</p>${input.scriptToken ? `<a class="add" href="/s/${input.scriptToken}" target="_blank" rel="noopener">${L.edit}</a>` : ''}${approve('script')}</div>
      <ol class="scenes">${input.script!.scenes
        .map((s, i) => `<li><b>${i + 1}</b><div>${s.narration.trim() ? `<p>${lines(s.narration)}</p>` : ''}${s.onScreenText.trim() ? `<p class="ost"><small>${L.onScreen}</small> ${lines(s.onScreenText)}</p>` : ''}</div></li>`)
        .join('')}</ol>`,
  };
  const js = { api: `/c/${input.token}`, L: { at: L.at, shot: L.shot, del: L.del, mine: L.mine, none: L.none, sure: L.sure, approved: L.approved, thanks: L.thanks, fail: L.fail, whole: L.whole, sentHead: L.sentHead }, key: `cp:${input.token}` };
  return `<!doctype html>
<html lang="${en ? 'en' : 'he'}" dir="${en ? 'ltr' : 'rtl'}"><head><meta charset="utf-8"><meta name="robots" content="noindex, nofollow"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style nonce="${input.nonce}">
*{box-sizing:border-box}[hidden]{display:none!important}
html,body{margin:0;background:#08080b;color:#f2f1f4;font:16px/1.5 Assistant,Heebo,Arial,sans-serif;text-align:start}
body{min-height:100vh;background:radial-gradient(90% 60% at 100% 0%,rgba(200,166,255,.13),transparent 60%),radial-gradient(70% 60% at 0% 100%,rgba(126,230,230,.08),transparent 60%),#08080b}
button,textarea,input{font:inherit;color:inherit}button{cursor:pointer}button:focus-visible,a:focus-visible,textarea:focus-visible,input:focus-visible{outline:2px solid #7ee6e6;outline-offset:2px}
header,main{max-width:1240px;margin:0 auto;padding:0 24px}
header{display:flex;align-items:center;gap:14px;padding-top:18px;padding-bottom:12px;flex-wrap:wrap}
header img{height:38px;border-radius:9px}header img.wide{border-radius:0}
h1{font-size:21px;margin:0;font-weight:800;line-height:1.2}header small{color:#a5a4ae;font-size:13px}
nav{display:flex;gap:4px;margin-inline-start:auto;padding:4px;border-radius:999px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.09)}
nav button{border:0;background:none;border-radius:999px;padding:8px 18px;color:#c9c8d1;font-weight:600}nav button[aria-selected=true]{background:rgba(255,255,255,.12);color:#fff}
.v{display:grid;grid-template-columns:minmax(0,1.75fr) minmax(290px,1fr);gap:22px;align-items:start}
.screen{background:#000;border-radius:18px;overflow:hidden;display:flex;justify-content:center;border:1px solid rgba(255,255,255,.09)}video{max-width:100%;width:100%;max-height:calc(100vh - 130px);display:block}
.hint{color:#a5a4ae;margin:0 0 12px;font-size:15px}.top{display:flex;gap:12px;align-items:center;margin-bottom:14px;flex-wrap:wrap}.top .hint{margin:0;flex:1 1 240px}
.box{background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.09);border-radius:16px;padding:12px}
.when{display:flex;justify-content:space-between;gap:10px;font-size:14px;margin-bottom:8px;flex-wrap:wrap}.when b{color:#7ee6e6;font-variant-numeric:tabular-nums}.when label{color:#a5a4ae}
textarea{width:100%;min-height:84px;resize:vertical;background:rgba(0,0,0,.35);border:1px solid rgba(255,255,255,.12);border-radius:11px;padding:10px 12px}
.add,.ok,.send{border-radius:999px;padding:9px 20px;font-weight:700;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.07);text-decoration:none;color:inherit}.box .add{margin-top:8px}
.send{border:0;color:#0a0a0b;background:linear-gradient(115deg,#7ee6e6,#a9bef7 45%,#c8a6ff)}.send:disabled{opacity:.5}
.done{color:#7ee6e6;font-weight:700}.end{margin-top:18px}
h3{font-size:14px;margin:18px 0 6px;color:#c9c8d1}.item{display:flex;gap:10px;align-items:baseline;padding:8px 0;border-top:1px solid rgba(255,255,255,.08)}.item span{flex:1;overflow-wrap:anywhere}.item b,.sent b{color:#7ee6e6;font-size:14px;white-space:nowrap}.item button{border:0;background:none;color:#a5a4ae;font-size:13px;text-decoration:underline}
.row{display:flex;gap:8px;margin-top:10px;flex-wrap:wrap}.row input{flex:1 1 130px;min-width:0;max-width:280px;background:rgba(0,0,0,.35);border:1px solid rgba(255,255,255,.12);border-radius:999px;padding:8px 16px}
.sent p{margin:0;padding:6px 0;color:#c9c8d1;border-top:1px solid rgba(255,255,255,.06);font-size:15px;overflow-wrap:anywhere}.msg{margin:10px 0 0;color:#7ee6e6}.msg.bad{color:#ffb3a8}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:14px}
.card{position:relative;text-align:start;padding:0;border:1px solid rgba(255,255,255,.09);border-radius:14px;overflow:hidden;background:rgba(255,255,255,.04)}.card:hover{border-color:rgba(126,230,230,.55)}
.card img,.noimg{width:100%;aspect-ratio:${ratio};object-fit:contain;display:grid;place-items:center;background:#14141a;color:#a5a4ae;font-size:14px}
.cap{display:flex;gap:9px;padding:9px 12px 11px;font-size:14px;line-height:1.4}.cap b{color:#7ee6e6}.cap span{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.card i{position:absolute;top:8px;inset-inline-end:8px;font-style:normal;font-size:13px;font-weight:700;background:#7ee6e6;color:#0a0a0b;border-radius:999px;padding:1px 9px}.card i:empty{display:none}
.scenes{list-style:none;margin:0;padding:0;max-width:820px}.scenes li{display:flex;gap:16px;padding:13px 0;border-top:1px solid rgba(255,255,255,.08)}.scenes li>b{color:#7ee6e6;min-width:22px}.scenes p{margin:0;font-size:18px}.scenes .ost{font-size:15px;color:#c9c8d1;margin-top:4px}.scenes small{color:#8d8c97}
dialog{border:1px solid rgba(255,255,255,.14);border-radius:20px;background:#111117;color:inherit;padding:16px;width:min(880px,94vw);max-height:94vh}dialog::backdrop{background:rgba(0,0,0,.72)}dialog img{width:100%;height:56vh;object-fit:contain;border-radius:12px;display:block;background:#000}
.dh{display:flex;justify-content:space-between;align-items:center;margin-bottom:10px}.dh button{border:0;background:none;color:#a5a4ae}dialog p{margin:10px 0}
main{padding-bottom:40px}
@media(max-width:820px){header,main{padding-inline:14px}nav{margin:0;width:100%}nav button{flex:1;padding:8px 6px}.v{grid-template-columns:minmax(0,1fr);gap:14px}video{max-height:62vh}.grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}}
</style></head><body>
<header>${logo ? `<img src="${logo}" alt="${esc(maker)}"${input.genesis ? ' class="wide"' : ''}>` : ''}<div><h1>${esc(title)}</h1><small>${input.clientName ? `<bdi>${esc(input.clientName)}</bdi> · ` : ''}<bdi>${esc(maker)}</bdi></small></div>
${tabs.length > 1 ? `<nav role="tablist">${tabs.map((t, i) => `<button role="tab" data-tab="${t}" aria-selected="${i === 0}">${L[t]}</button>`).join('')}</nav>` : ''}</header>
<main>${tabs.map((t, i) => `<section data-panel="${t}"${i ? ' hidden' : ''}>${panel[t]()}</section>`).join('')}</main>
${input.shots ? `<dialog id="dlg"><div class="dh"><b id="dn"></b><button id="dx">${L.close}</button></div><img id="di" alt=""><p id="dt"></p><textarea id="dtext" maxlength="450" placeholder="${L.write}"></textarea><div class="row"><button class="add" id="dadd">${L.add}</button></div></dialog>` : ''}
<template id="foot"><div class="row"><input class="who" maxlength="60" placeholder="${L.name}" aria-label="${L.name}"><button class="send">${L.send}</button></div></template>
<script nonce="${input.nonce}">
var CHECK=${JSON.stringify(HTML_ICON.check).replace(/</g, '\\u003c')};
(function(){
var C=${JSON.stringify(js).replace(/</g, '\\u003c')},L=C.L,$=function(s,r){return(r||document).querySelector(s)},$$=function(s){return [].slice.call(document.querySelectorAll(s))};
var S={items:[],name:''};try{S=Object.assign(S,JSON.parse(localStorage.getItem(C.key)||'{}'))}catch(e){}
function save(){try{localStorage.setItem(C.key,JSON.stringify(S))}catch(e){}}
function tc(s){return Math.floor(s/60)+':'+('0'+Math.floor(s%60)).slice(-2)}
function el(t,c,x){var e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=x;return e}
var msg=null,gone=[];
function row(i){var r=el('div','item');r.appendChild(el('b','',i.shotId?L.shot+' '+i.n:i.atSec==null?L.whole:tc(i.atSec)));r.appendChild(el('span','',i.text));return r}
function draw(){$$('[data-list]').forEach(function(box){var k=box.dataset.list;box.textContent='';
 var mine=S.items.filter(function(i){return (i.shotId?'storyboard':'video')===k});
 if(mine.length){box.appendChild(el('h3','',L.mine));mine.forEach(function(i){var r=row(i);var d=el('button','',L.del);d.onclick=function(){S.items.splice(S.items.indexOf(i),1);save();draw()};r.appendChild(d);box.appendChild(r)});
  box.appendChild(document.importNode($('#foot').content,true));var w=$('.who',box);w.value=S.name;w.oninput=function(){S.name=w.value;save()};$('.send',box).onclick=function(){send(this,mine)}}
 else if(k==='video'&&!gone.length&&!document.querySelector('.sent'))box.appendChild(el('p','hint',L.none));
 if(msg&&msg.k===k)box.appendChild(el('p','msg'+(msg.bad?' bad':''),msg.t));
 var was=gone.filter(function(i){return (i.shotId?'storyboard':'video')===k});if(was.length){box.appendChild(el('h3','',L.sentHead));was.forEach(function(i){box.appendChild(row(i))})}});
 $$('[data-count]').forEach(function(i){var n=S.items.filter(function(x){return x.shotId===i.dataset.count}).length;i.textContent=n||''})}
function post(p,b){return fetch(C.api+p,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}).then(function(r){return r.json().catch(function(){return{}}).then(function(j){if(!r.ok)throw new Error(j.message||'');return j})})}
function send(btn,mine){btn.disabled=true;var k=mine[0].shotId?'storyboard':'video';
 post('/notes',{name:S.name,items:mine.map(function(i){return{text:i.text,atSec:i.atSec,shotId:i.shotId}})}).then(function(){S.items=S.items.filter(function(i){return mine.indexOf(i)<0});gone=gone.concat(mine);save();msg={k:k,t:L.thanks};draw()}).catch(function(e){msg={k:k,t:e.message||L.fail,bad:1};draw()})}
$$('[data-tab]').forEach(function(b){b.onclick=function(){$$('[data-tab]').forEach(function(x){x.setAttribute('aria-selected',x===b)});$$('[data-panel]').forEach(function(p){p.hidden=p.dataset.panel!==b.dataset.tab});var v=$('#vid');if(v&&b.dataset.tab!=='video')v.pause()}});
$$('[data-approve]').forEach(function(b){var armed=0,t=b.textContent;b.onclick=function(){if(!armed){armed=1;b.textContent=L.sure;setTimeout(function(){if(armed===1){armed=0;b.textContent=t}},4000);return}armed=2;b.disabled=true;post('/approve',{section:b.dataset.approve,name:S.name}).then(function(){b.replaceWith((function(){var d=el('span','done','');d.innerHTML=CHECK+' ';d.appendChild(document.createTextNode(L.approved));return d})())}).catch(function(e){armed=0;b.disabled=false;b.textContent=t;msg={k:b.dataset.approve,t:e.message||L.fail,bad:1};draw()})}});
var v=$('#vid');if(v){var when=$('#when'),whole=$('#whole'),vt=$('#vtext');
 var show=function(){when.textContent=whole.checked?L.whole:L.at+tc(v.currentTime)};v.ontimeupdate=v.onseeking=show;whole.onchange=show;vt.onfocus=function(){v.pause()};
 $('#vadd').onclick=function(){var x=vt.value.trim();if(!x){vt.focus();return}msg=null;S.items.push({text:x,atSec:whole.checked?null:Math.round(v.currentTime*10)/10});vt.value='';whole.checked=false;show();save();draw()}}
var d=$('#dlg'),cur=null;if(d){$$('[data-shot]').forEach(function(c){c.onclick=function(){cur={shotId:c.dataset.shot,n:c.dataset.n};$('#dn').textContent=L.shot+' '+cur.n;var i=$('#di');i.hidden=!c.dataset.src;if(c.dataset.src){var big=c.dataset.src,pre=new Image();i.src=$('img',c).src;pre.onload=function(){if(cur.shotId===c.dataset.shot)i.src=big};pre.src=big}$('#dt').textContent=$('.cap span',c).innerText;$('#dtext').value='';d.showModal()}});
 $('#dx').onclick=function(){d.close()};d.onclick=function(e){if(e.target===d)d.close()};
 $('#dadd').onclick=function(){var x=$('#dtext').value.trim();if(!x){$('#dtext').focus();return}msg=null;S.items.push({text:x,shotId:cur.shotId,n:cur.n,atSec:null});save();draw();d.close()}}
draw();
})();
</script></body></html>`;
}
