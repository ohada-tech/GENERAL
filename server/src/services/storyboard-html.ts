/**
 * הסטורי בורד כמצגת ללקוח (דף בדפדפן ← "שמור כ-PDF"): עמוד פתיחה, ואז עמוד לכל שוט —
 * התמונה בגודל מלא, ולצידה מה שהמערכת מציגה בשוט: סצנה, קריינות, טקסט על המסך, מה רואים ומצלמה.
 * A4 לרוחב, מימין לשמאל (באנגלית משמאל לימין). בלי מידע פנימי (פרומפטים, מודלים, סטטוס אישור).
 */
import { HTML_ICON } from './html-icons.js';
import fs from 'node:fs';
import path from 'node:path';
import { STORY_ROLE_LABELS, STORY_ROLE_LABELS_EN, type ScriptContent, type Shot } from '@apos/shared';
import { REPO_ROOT } from '../config.js';
import type { BrandImage } from './branding.js';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const lines = (s: string) => esc(s.trim()).replace(/\r?\n/g, '<br>');
const dataUri = (img: { type: string; data: Buffer }) => `data:image/${img.type === 'jpg' ? 'jpeg' : img.type};base64,${img.data.toString('base64')}`;
const two = (n: number) => String(n).padStart(2, '0');

export function studioLogo() {
  const p = path.join(REPO_ROOT, 'web', 'public', 'icons', 'icon-192.png');
  return fs.existsSync(p) ? dataUri({ type: 'png', data: fs.readFileSync(p) }) : null;
}

const L_HE = {
  title: 'סטורי בורד', client: 'לקוח', version: 'גרסה', date: 'תאריך', shots: 'שוטים', length: 'אורך משוער', sec: 'שנ׳', scene: 'סצנה',
  narration: 'קריינות', onScreen: 'טקסט על המסך', what: 'מה רואים', camera: 'מצלמה', noImage: 'התמונה תתווסף בהמשך', noNarration: 'בלי קריינות בשוט הזה',
  approval: 'הערות ואישור', notes: 'הערות', name: 'שם', approved: 'מאושר', changes: 'נדרשים שינויים', save: 'שמור כ-PDF',
  saveHint: 'בחלון שנפתח: יעד ← "שמירה כ-PDF" · פריסה לרוחב', loading: 'טוען תמונות…',
};
const L_EN: typeof L_HE = {
  title: 'Storyboard', client: 'Client', version: 'Version', date: 'Date', shots: 'Shots', length: 'Est. length', sec: 's', scene: 'Scene',
  narration: 'Narration', onScreen: 'On-screen text', what: 'What we see', camera: 'Camera', noImage: 'Frame coming soon', noNarration: 'No narration in this shot',
  approval: 'Notes & approval', notes: 'Notes', name: 'Name', approved: 'Approved', changes: 'Changes needed', save: 'Save as PDF',
  saveHint: 'In the print window choose “Save as PDF” · Landscape', loading: 'Loading frames…',
};

export interface StoryboardViewShot {
  shot: Shot;
  /** כתובת התמונה שהסטורי בורד מציג (פריים, תמונה שהועלתה או רפרנס מאושר) */
  imageUrl: string | null;
}

export function storyboardHtml(input: {
  shots: StoryboardViewShot[];
  script: ScriptContent | null;
  projectName: string;
  clientName: string;
  version: number;
  createdAt: string;
  aspectRatio: string;
  english?: boolean;
  brand?: 'genesis' | 'studio';
  genesisLogo?: BrandImage | null;
  ownerName?: string;
}): string {
  const en = !!input.english;
  const L = en ? L_EN : L_HE;
  const roles = en ? STORY_ROLE_LABELS_EN : STORY_ROLE_LABELS;
  const fmtDate = (iso: string) => new Date(iso).toLocaleDateString(en ? 'en-GB' : 'he-IL', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Jerusalem' });
  const total = input.shots.reduce((s, x) => s + (x.shot.durationSec || 0), 0);
  const genesis = input.brand === 'genesis';
  const logo = genesis ? (input.genesisLogo ? dataUri(input.genesisLogo) : null) : studioLogo();
  const maker = genesis ? `Genesis · ${input.ownerName || 'Ohad Alfi'}` : 'Ohad Alfi · AI Production Studio';
  // אנכי: התמונה צרה וגבוהה, ויותר מקום לטקסט; רוחבי: התמונה תופסת את רוב העמוד
  const [aw, ah] = (input.aspectRatio || '16:9').split(':').map(Number);
  const ratio = aw && ah ? aw / ah : 16 / 9;
  const vertical = ratio < 1;
  const title = input.script?.title || input.projectName;
  const n = input.shots.length;

  const sceneOf = (s: Shot) => input.script?.scenes[s.sceneIndex] ?? null;
  const cameraLine = (s: Shot) => [s.shotType, s.cameraAngle, s.movement, s.lens].map((x) => x.trim()).filter(Boolean).join(' · ');

  const frame = (x: StoryboardViewShot, cls: string) =>
    x.imageUrl
      ? `<img class="${cls}" src="${esc(x.imageUrl)}" alt="" loading="eager" decoding="async">`
      : `<div class="${cls} empty"><span>${L.noImage}</span></div>`;

  const cover = `<section class="sheet cover">
    <div class="cover-top">
      ${logo ? `<img class="logo${genesis ? ' wide' : ''}" src="${logo}" alt="">` : ''}
      <span class="maker">${esc(maker)}</span>
    </div>
    <div class="cover-main">
      <div class="kicker">${L.title}</div>
      <h1>${esc(title)}</h1>
      ${input.script?.logline ? `<p class="logline" dir="auto">${esc(input.script.logline)}</p>` : ''}
      <div class="facts">
        ${input.clientName ? `<div><span>${L.client}</span><b dir="auto">${esc(input.clientName)}</b></div>` : ''}
        <div><span>${L.version}</span><b>v${input.version}</b></div>
        <div><span>${L.date}</span><b>${fmtDate(input.createdAt)}</b></div>
        <div><span>${L.shots}</span><b>${n}</b></div>
        ${total ? `<div><span>${L.length}</span><b>${Math.round(total)} ${L.sec}</b></div>` : ''}
      </div>
    </div>
    <div class="strip ${vertical ? 'v' : 'h'}">${input.shots
      .slice(0, vertical ? 12 : 8)
      .map((x) => `<figure>${frame(x, 'thumb')}<figcaption>${two(x.shot.number)}</figcaption></figure>`)
      .join('')}</div>
  </section>`;

  const pages = input.shots
    .map((x, i) => {
      const s = x.shot;
      const sc = sceneOf(s);
      const role = sc ? roles[sc.storyRole] ?? '' : '';
      const onScreen = sc?.onScreenText?.trim() ?? '';
      const cam = cameraLine(s);
      return `<section class="sheet shot ${vertical ? 'v' : 'h'}">
      <div class="media">${frame(x, 'img')}</div>
      <div class="info">
        <div class="num">${two(s.number)}${s.number <= n && input.shots.at(-1)!.shot.number === n ? `<small>/${two(n)}</small>` : ''}</div>
        <div class="tags"><span>${L.scene} ${s.sceneIndex + 1}</span>${role ? `<span>${esc(role)}</span>` : ''}${s.durationSec ? `<span>${s.durationSec}${L.sec}</span>` : ''}</div>
        <div class="block vo">
          <label>${L.narration}</label>
          ${s.narration.trim() ? `<p dir="auto">${lines(s.narration)}</p>` : `<p class="none">${L.noNarration}</p>`}
        </div>
        ${onScreen ? `<div class="block ost"><label>${L.onScreen}</label><p dir="auto">${lines(onScreen)}</p></div>` : ''}
        ${s.action.trim() ? `<div class="block what"><label>${L.what}</label><p dir="auto">${lines(s.action)}</p></div>` : ''}
        ${cam ? `<div class="block cam"><label>${L.camera}</label><p dir="auto">${esc(cam)}</p></div>` : ''}
      </div>
      <footer><span>${esc(title)}</span><span>${L.title} v${input.version}</span><span>${i + 2}</span></footer>
    </section>`;
    })
    .join('');

  const approval = `<section class="sheet approve">
    <h2>${L.approval}</h2>
    <div class="fill"><span>${L.notes}:</span></div><div class="fill"></div><div class="fill"></div><div class="fill"></div>
    <div class="sign"><span>${L.name}: ____________________</span><span>${L.date}: ____________</span><b>☐ ${L.approved} &nbsp;&nbsp; ☐ ${L.changes}</b></div>
    <footer><span>${esc(title)}</span><span>${esc(maker)}</span><span>${n + 2}</span></footer>
  </section>`;

  return `<!doctype html>
<html lang="${en ? 'en' : 'he'}" dir="${en ? 'ltr' : 'rtl'}">
<head>
<meta charset="utf-8">
<meta name="robots" content="noindex, nofollow">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(`${input.projectName} - ${L.title} v${input.version}`)}</title>
<style>
  :root { --bg: #0b0b0f; --panel: #15151c; --ink: #f2f1f4; --muted: #a5a4ae; --faint: #6e6d78; --line: rgba(255,255,255,.09);
          --grad: linear-gradient(115deg,#7ee6e6,#a9bef7 45%,#c8a6ff); }
  * { box-sizing: border-box; }
  html, body { margin: 0; background: #050507; color: var(--ink); font-family: 'Assistant', 'Heebo', Arial, sans-serif; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .bar { position: sticky; top: 0; z-index: 5; display: flex; gap: 12px; align-items: center; justify-content: center; flex-wrap: wrap; padding: 10px 16px; background: #141418; font-size: 14px; border-bottom: 1px solid var(--line); }
  .bar button { font: inherit; font-weight: 700; border: 0; border-radius: 999px; padding: 8px 22px; cursor: pointer; background: var(--grad); color: #0a0a0b; }
  .bar button:disabled { opacity: .5; cursor: wait; }
  .bar span { color: var(--muted); }
  .sheet { position: relative; width: 297mm; height: 210mm; margin: 18px auto; background: var(--bg); overflow: hidden; break-after: page; page-break-after: always; box-shadow: 0 20px 60px -30px rgba(0,0,0,.9); }
  .sheet:last-child { break-after: auto; page-break-after: auto; }
  footer { position: absolute; bottom: 7mm; inset-inline: 12mm; display: flex; justify-content: space-between; gap: 12px; font-size: 9.5pt; color: var(--faint); letter-spacing: .02em; }

  /* פתיחה */
  .cover { padding: 14mm 16mm; display: flex; flex-direction: column; background: radial-gradient(120% 90% at 100% 0%, rgba(200,166,255,.16), transparent 55%), radial-gradient(90% 80% at 0% 100%, rgba(126,230,230,.10), transparent 60%), var(--bg); }
  .cover-top { display: flex; align-items: center; gap: 12px; }
  .cover-top .logo { width: 13mm; height: 13mm; border-radius: 3mm; }
  .cover-top .logo.wide { width: auto; height: 11mm; border-radius: 0; }
  .maker { color: var(--muted); font-size: 10pt; }
  .cover-main { margin-top: 12mm; }
  .kicker { display: inline-block; font-size: 10pt; font-weight: 700; letter-spacing: .14em; text-transform: uppercase; color: #b9b2ff; }
  h1 { font-size: 38pt; line-height: 1.08; margin: 3mm 0 3mm; font-weight: 800; max-width: 230mm; }
  .logline { color: var(--muted); font-size: 14pt; margin: 0 0 7mm; max-width: 220mm; line-height: 1.45; }
  .facts { display: flex; flex-wrap: wrap; gap: 4mm 10mm; }
  .facts div { display: flex; flex-direction: column; gap: 1mm; }
  .facts span { font-size: 9pt; color: var(--faint); }
  .facts b { font-size: 13pt; font-weight: 700; }
  .strip { margin-top: auto; display: grid; gap: 3mm; }
  .strip.h { grid-template-columns: repeat(8, 1fr); }
  .strip.v { grid-template-columns: repeat(12, 1fr); }
  .strip figure { margin: 0; }
  .strip .thumb { width: 100%; aspect-ratio: ${aw || 16} / ${ah || 9}; object-fit: cover; border-radius: 2mm; display: block; background: var(--panel); }
  .strip .thumb.empty { display: grid; place-items: center; }
  .strip .thumb.empty span { display: none; }
  .strip figcaption { font-size: 8pt; color: var(--faint); margin-top: 1mm; }

  /* עמוד שוט: התמונה בצד שבו מתחילים לקרוא (ימין בעברית), הטקסט לידה */
  .shot { display: grid; gap: 10mm; padding: 12mm 12mm 16mm; }
  .shot.h { grid-template-columns: 182mm 1fr; }
  .shot.v { grid-template-columns: 104mm 1fr; }
  .media { min-height: 0; height: 100%; display: flex; align-items: center; justify-content: center; background: var(--panel); border-radius: 5mm; overflow: hidden; }
  .media .img { width: 100%; height: 100%; object-fit: contain; display: block; }
  .media .img.empty { display: grid; place-items: center; color: var(--faint); font-size: 12pt; }
  .info { min-width: 0; display: flex; flex-direction: column; justify-content: center; gap: 5mm; overflow: hidden; }
  /* צבע אחיד ולא טקסט בגרדיאנט: בהדפסה ל-PDF גרדיאנט על טקסט יוצא כמסגרת */
  .num { font-size: 46pt; line-height: .9; font-weight: 800; color: #c8a6ff; }
  .num small { font-size: 14pt; font-weight: 600; color: var(--faint); margin-inline-start: 2mm; }
  .tags { display: flex; flex-wrap: wrap; gap: 2mm; }
  .tags span { font-size: 9.5pt; color: var(--muted); border: 1px solid var(--line); border-radius: 999px; padding: .8mm 3mm; }
  .block label { display: block; font-size: 8.5pt; font-weight: 700; letter-spacing: .08em; color: var(--faint); margin-bottom: 1.2mm; }
  .block p { margin: 0; line-height: 1.5; }
  .vo p { font-size: 16pt; font-weight: 600; color: var(--ink); border-inline-start: 2px solid #c8a6ff; padding-inline-start: 4mm; }
  .vo p.none { font-size: 11pt; font-weight: 400; color: var(--faint); border: 0; padding: 0; }
  .ost p { font-size: 12.5pt; font-weight: 700; }
  .what p { font-size: 11pt; color: var(--muted); }
  .cam p { font-size: 9.5pt; color: var(--faint); }
  .shot.h .vo p { font-size: 14pt; }

  /* אישור */
  .approve { padding: 16mm; }
  .approve h2 { font-size: 22pt; margin: 0 0 10mm; }
  .approve .fill { border-bottom: 1px solid var(--line); height: 13mm; color: var(--muted); font-size: 11pt; display: flex; align-items: flex-end; padding-bottom: 2mm; }
  .approve .sign { display: flex; gap: 14mm; flex-wrap: wrap; color: var(--muted); font-size: 12pt; margin-top: 12mm; }
  .approve .sign b { color: var(--ink); font-weight: 400; }

  @page { size: A4 landscape; margin: 0; }
  @media print {
    html, body { background: var(--bg); }
    .bar { display: none; }
    .sheet { margin: 0; box-shadow: none; }
  }
  @media screen and (max-width: 1150px) {
    .sheet { width: auto; height: auto; min-height: 0; margin: 10px; aspect-ratio: auto; }
    .shot, .shot.h, .shot.v { grid-template-columns: 1fr; }
    .media { height: auto; }
    .media .img { height: auto; max-height: 75vh; }
    footer { position: static; margin-top: 8mm; }
    .strip.h, .strip.v { grid-template-columns: repeat(4, 1fr); }
  }
</style>
</head>
<body>
  <div class="bar"><button type="button" id="save" onclick="window.print()">${HTML_ICON.download} ${L.save}</button><span id="hint">${L.saveHint}</span></div>
  ${cover}
  ${pages}
  ${approval}
<script>
  // לא שומרים לפני שכל התמונות נטענו — אחרת יש עמודים ריקים ב-PDF
  (function () {
    var imgs = Array.prototype.slice.call(document.images), btn = document.getElementById('save'), hint = document.getElementById('hint'), base = hint.textContent;
    var left = imgs.filter(function (i) { return !i.complete; }).length;
    if (!left) return;
    btn.disabled = true; hint.textContent = ${JSON.stringify(L.loading)};
    imgs.forEach(function (i) { if (i.complete) return; var done = function () { if (--left <= 0) { btn.disabled = false; hint.textContent = base; } }; i.addEventListener('load', done); i.addEventListener('error', done); });
  })();
</script>
</body>
</html>`;
}
